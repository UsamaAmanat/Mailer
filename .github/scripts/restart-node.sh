#!/bin/bash
# Recycle the LiteSpeed Node process after a deploy. LiteSpeed starts a fresh
# one from the uploaded files on the next request.
#
# Only the web process (named "lsnode:<app root>") is stopped. Cron workers
# (bin/worker.js) are left alone so a send in progress is never killed; each
# worker run is short and picks up the new code on its next cron tick.
set -eu

account="$1"
app="/home/${account}/apps/mailer"
mkdir -p "${app}/tmp" "${app}/logs"
touch "${app}/tmp/restart.txt"
chmod +x "${app}/bin/backup.sh" 2>/dev/null || true

stop_matches() {
  signal="$1"
  ps -u "$account" -o pid=,args= | while read -r pid args; do
    case "$args" in
      *lsnode:"${app}"*|*"${app}/server.js"*)
        kill ${signal} "$pid" 2>/dev/null || true
        ;;
      *lsnode.js*)
        # nameless leftover lsnode processes of this app (matched by working dir)
        cwd=$(readlink "/proc/${pid}/cwd" 2>/dev/null || true)
        if [ "${cwd%/}" = "${app}" ]; then kill ${signal} "$pid" 2>/dev/null || true; fi
        ;;
    esac
  done
}

stop_matches ""
sleep 2
stop_matches "-9"

# Warm the app so migrations run now rather than on a visitor's first request.
# Reads APP_URL from ~/.mailer.env when present; failure here is not fatal.
if [ -f "/home/${account}/.mailer.env" ]; then
  url=$(grep -E '^APP_URL=' "/home/${account}/.mailer.env" | tail -1 | cut -d= -f2- | tr -d '"'"'"' ')
  if [ -n "${url}" ] && command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --max-time 30 "${url}/healthz" && echo "App is up: ${url}" || echo "Warm-up request failed (app will start on next visit)."
  fi
fi
