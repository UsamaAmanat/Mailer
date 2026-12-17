#!/bin/sh
# Watchdog, run from cron every 5 minutes:
#   /bin/sh /home/USER/apps/mailer/bin/watchdog.sh >> ~/mailer-data/logs/cron.log 2>&1
#
# 1. Kills cron workers that are clearly hung. bin/worker.js already stops
#    itself after its time budget + 45 s (at most ~6 minutes for "health"),
#    so anything older than 10 minutes is stuck.
# 2. Requests APP_URL/healthz (which also checks the database). If it fails
#    twice in a row, stops the LiteSpeed web process for this app so a fresh one
#    starts on the next request, the same as "Stop" + "Start" in DirectAdmin.
# 0. Logs the top thread users when the account is above 40 threads
#    (WATCHDOG_THREAD_WARN), to trace hitting the CloudLinux process limit.
# Prints nothing when everything is healthy.

app="$(cd "$(dirname "$0")/.." && pwd)"
user="$(id -un)"
env_file="${MAILER_ENV_FILE:-$HOME/.mailer.env}"
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# ---- 0. thread usage (CloudLinux NPROC counts threads). When the account is
# busy, log which processes hold the threads so a spike can be traced later.
threads=$(ps -u "$user" -L --no-headers 2>/dev/null | wc -l)
if [ "${threads:-0}" -gt "${WATCHDOG_THREAD_WARN:-40}" ] 2>/dev/null; then
  echo "$(ts) watchdog: account is using ${threads} threads; top processes (pid threads age_s command):"
  ps -u "$user" -o pid=,nlwp=,etimes=,args= --sort=-nlwp 2>/dev/null | head -10 | sed 's/^/    /'
fi

# ---- 1. stuck workers
ps -u "$user" -o pid=,etimes=,args= 2>/dev/null | while read -r pid secs args; do
  case "$args" in
    *"$app/bin/worker.js"*)
      if [ "${secs:-0}" -gt 600 ] 2>/dev/null; then
        echo "$(ts) watchdog: killing stuck worker pid $pid (running ${secs}s): $args"
        kill -9 "$pid" 2>/dev/null
      fi
      ;;
  esac
done

# ---- 1b. leftover web processes: a live instance renames itself to
# "lsnode:<app>" right after starting. A nameless "node .../lsnode.js" of this
# app that is older than 10 minutes is a leftover that failed to exit; LiteSpeed
# can keep routing requests to it, so every page hangs. Remove it.
ps -u "$user" -o pid=,etimes=,args= 2>/dev/null | while read -r pid secs args; do
  case "$args" in
    *lsnode.js*)
      cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
      if [ "${cwd%/}" = "$app" ] && [ "${secs:-0}" -gt 600 ] 2>/dev/null; then
        echo "$(ts) watchdog: killing leftover web process pid $pid (nameless lsnode.js, ${secs}s old)"
        kill -9 "$pid" 2>/dev/null
      fi
      ;;
  esac
done

# ---- 2. web app
url=""
if [ -f "$env_file" ]; then
  url=$(grep -E '^APP_URL=' "$env_file" | tail -1 | cut -d= -f2- | tr -d "\"' ")
fi
[ -n "$url" ] || exit 0
command -v curl >/dev/null 2>&1 || exit 0

# /healthz proves the process and database answer; /login also goes through the
# session store, CSRF and page rendering, which is what a person actually hits.
check() {
  curl -fsS -o /dev/null --max-time 25 "$url/healthz" 2>/dev/null &&
    curl -fsS -o /dev/null --max-time 25 "$url/login" 2>/dev/null
}

check && exit 0
sleep 20
check && exit 0

echo "$(ts) watchdog: $url not answering; restarting the web app. Evidence:"
for p in /healthz /login; do
  echo "    GET $p -> $(curl -s -o /dev/null -w '%{http_code} in %{time_total}s' --max-time 25 "$url$p" 2>&1)"
done
echo "    processes (pid cpu% threads age_s state command):"
ps -u "$user" -o pid=,pcpu=,nlwp=,etimes=,stat=,args= 2>/dev/null | grep -E 'lsnode|server\.js|worker\.js' | grep -v grep | sed 's/^/      /'
tail -5 "$app/stderr.log" 2>/dev/null | sed 's/^/    stderr: /'
# Matches the named web process ("lsnode:<app>") and also nameless leftover
# "node .../lsnode.js" processes whose working directory is this app.
stop_web() {
  ps -u "$user" -o pid=,args= | while read -r pid args; do
    case "$args" in
      *lsnode:"$app"*|*"$app/server.js"*) kill $1 "$pid" 2>/dev/null ;;
      *lsnode.js*)
        cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
        [ "${cwd%/}" = "$app" ] && kill $1 "$pid" 2>/dev/null
        ;;
    esac
  done
}
stop_web ""
sleep 3
stop_web "-9"

if check; then
  echo "$(ts) watchdog: web app is answering again"
else
  echo "$(ts) watchdog: web app still not answering (check stderr.log and the database)"
fi
