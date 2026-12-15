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

# ---- 2. web app
url=""
if [ -f "$env_file" ]; then
  url=$(grep -E '^APP_URL=' "$env_file" | tail -1 | cut -d= -f2- | tr -d "\"' ")
fi
[ -n "$url" ] || exit 0
command -v curl >/dev/null 2>&1 || exit 0

check() { curl -fsS -o /dev/null --max-time 25 "$url/healthz" 2>/dev/null; }

check && exit 0
sleep 20
check && exit 0

echo "$(ts) watchdog: $url/healthz not answering; restarting the web app"
stop_web() {
  ps -u "$user" -o pid=,args= | while read -r pid args; do
    case "$args" in
      *lsnode:"$app"*|*"$app/server.js"*) kill $1 "$pid" 2>/dev/null ;;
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
