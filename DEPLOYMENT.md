# Deployment

Mailer runs at **https://app.techviq.com** on the DirectAdmin account **`techviqc`**. Every push to `main` on GitHub (`UsamaAmanat/Mailer`) is tested and deployed automatically. LiteSpeed runs the web app, and cron jobs run the background workers that send email and read replies.

This file records the exact setup that works, in the order it was done, plus every problem hit along the way and its fix. To learn how to *use* the app, read [aboutmailer.md](aboutmailer.md).

---

## How a release works

A push to `main` runs [.github/workflows/deploy.yml](.github/workflows/deploy.yml):

1. GitHub installs dependencies with Node.js 22 and runs `npm test`. If any test fails, nothing is uploaded and the live app keeps running. The test step stops after 8 minutes and the whole job after 15, so a hang can't block deploys.
2. `npm ci --omit=dev` keeps only production dependencies. There is no build step.
3. `rsync --delete` uploads the project to `/home/techviqc/apps/mailer/`. The upload never sends and never deletes: `/tmp/`, `/stderr.log`, `/logs/`, `/uploads/`, `/backups/`, `/data/`, `/.env`. The patterns start with `/` so they only match at the top level; a source folder such as `src/modules/deliverability/data/` must still upload.
4. [.github/scripts/restart-node.sh](.github/scripts/restart-node.sh) stops the running web process (only the `lsnode:` process for this app, never a cron worker) and requests `/healthz`. LiteSpeed starts a fresh process, and database migrations run on startup.

A deploy takes about 2–3 minutes. Your data and `~/.mailer.env` are never touched.

---

## Where everything lives

| What | Where | Notes |
|---|---|---|
| App code | `/home/techviqc/apps/mailer/` | Replaced on every deploy. Never edit files here by hand. |
| Settings and secrets | `/home/techviqc/.mailer.env` | The only config file. Read by the web app **and** the cron workers. `chmod 600`. |
| Logs, uploads, backups | `/home/techviqc/mailer-data/{logs,uploads,backups}` | Outside the app folder, so deploys never remove them. |
| Web docroot | `/home/techviqc/domains/app.techviq.com/public_html/` | Holds only the Passenger `.htaccess` (and the renamed placeholder). |
| Node environment | `/home/techviqc/nodevenv/apps/mailer/22/` | Created by **Setup Node.js App**. |
| Node binary used by cron | `/opt/alt/alt-nodejs22/root/usr/bin/node` | As shown under **Settings → System status** in the app. |
| Database | MySQL `techviqc_mailer` (user `techviqc_mailer`) | Tables are created and updated automatically on startup. |
| Web process errors | `/home/techviqc/apps/mailer/stderr.log` | Read this first when the site shows 503. |

---

## First-time setup (the steps that worked)

### 1. GitHub repository
On the PC, in the project folder:
```bash
git init -b main
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/UsamaAmanat/Mailer.git
git push -u origin main
```

### 2. Deploy key and GitHub secrets
SSH is only used by GitHub. You never need to SSH from your PC; the **DirectAdmin Terminal** in the browser is enough. In that Terminal:
```bash
whoami                                           # -> SSH_USER
hostname -f                                      # -> SSH_HOST
grep -i '^Port' /etc/ssh/sshd_config 2>/dev/null || ss -tln   # -> SSH_PORT (ask the host if unclear)
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/mailer_deploy -N "" -C "github-mailer-deploy"
cat ~/.ssh/mailer_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
cat ~/.ssh/mailer_deploy                         # copy ALL of it -> SSH_PRIVATE_KEY
```
On GitHub, go to the repo → **Settings → Secrets and variables → Actions → Secrets** and add `SSH_HOST`, `SSH_USER`, `SSH_PORT` and `SSH_PRIVATE_KEY`. Then delete the private copy from the server:
```bash
rm ~/.ssh/mailer_deploy
```
To revoke deploy access later, delete the line ending in `github-mailer-deploy` from `~/.ssh/authorized_keys`.

### 3. MySQL database
DirectAdmin → **MySQL Management** → create database `mailer` with user `mailer`. DirectAdmin prefixes both, so the real names are `techviqc_mailer`. Keep the password.

### 4. Subdomain and SSL
- DirectAdmin → **Subdomain Management** → add `app`.
- DirectAdmin → **SSL Certificates** → Let's Encrypt for `app.techviq.com`.

On this server, DirectAdmin created the subdomain as its own domain folder: `~/domains/app.techviq.com/public_html/`, **not** `~/domains/techviq.com/public_html/app/`.

### 5. Settings file
In the DirectAdmin Terminal:
```bash
mkdir -p ~/mailer-data/logs ~/mailer-data/uploads ~/mailer-data/backups
for i in 1 2 3 4; do openssl rand -base64 32; done      # four secrets
nano ~/.mailer.env
```
Contents. Use the real account name in the paths, or `~/`; never the placeholder `USER`:
```ini
NODE_ENV=production
APP_URL=https://app.techviq.com

DB_CLIENT=mysql2
DB_HOST=localhost
DB_PORT=3306
DB_NAME=techviqc_mailer
DB_USER=techviqc_mailer
DB_PASSWORD=<database password>

APP_ENC_KEY=<secret 1>
SESSION_SECRET=<secret 2>
TRACKING_SECRET=<secret 3>
CRON_SECRET=<secret 4>

GLOBAL_HOURLY_CAP=100
GLOBAL_DAILY_CAP=500

LOG_DIR=/home/techviqc/mailer-data/logs
UPLOAD_DIR=/home/techviqc/mailer-data/uploads
BACKUP_DIR=/home/techviqc/mailer-data/backups
```
Save in nano with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**. Then run:
```bash
chmod 600 ~/.mailer.env
```
**Keep `APP_ENC_KEY` in a password manager.** It encrypts the stored mailbox passwords; if it's lost, every mailbox password has to be re-entered.

Set the two caps to the host's real outbound limits once they confirm them.

### 6. Setup Node.js App
DirectAdmin → **Setup Node.js App** → **Create Application**:

| Setting | Value |
|---|---|
| Node.js version | 22 |
| Application mode | Production |
| Application root | `apps/mailer` |
| Application URL | choose **`app.techviq.com`** from the dropdown, path empty |
| Startup file | `server.js` |
| State | Started |

- Leave environment variables empty; everything comes from `~/.mailer.env`.
- **Never click Run NPM Install or Run JS Script.** The deploy uploads `node_modules` itself.

The panel writes this block into `~/domains/app.techviq.com/public_html/.htaccess`. It must stay there, once:
```
PassengerAppRoot "/home/techviqc/apps/mailer"
PassengerNodejs "/home/techviqc/nodevenv/apps/mailer/22/bin/node"
PassengerStartupFile server.js
```

### 7. Remove the DirectAdmin placeholder page
LiteSpeed serves real files before the app, so the default `index.html` hides the app:
```bash
mv ~/domains/app.techviq.com/public_html/index.html ~/domains/app.techviq.com/public_html/index.html.placeholder
```

### 8. First deploy
GitHub → **Actions → Deploy → Run workflow**, or push to `main`. Wait for the green tick.

### 9. Create the owner account
Open https://app.techviq.com, fill in the setup wizard, then turn on two-factor login under **Account & security**.

### 10. Cron jobs
DirectAdmin → **Advanced Features → Cron Jobs**: six jobs. Put the first five values in the time boxes (Minute, Hour, Day of Month, Month, Day of Week) and the rest in **Command**, on one line:

| Minute | Hour | DoM | Month | DoW | Command |
|---|---|---|---|---|---|
| `*` | `*` | `*` | `*` | `*` | `/opt/alt/alt-nodejs22/root/usr/bin/node --v8-pool-size=2 /home/techviqc/apps/mailer/bin/worker.js send >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |
| `*/2` | `*` | `*` | `*` | `*` | `/opt/alt/alt-nodejs22/root/usr/bin/node --v8-pool-size=2 /home/techviqc/apps/mailer/bin/worker.js inbox >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |
| `*/15` | `*` | `*` | `*` | `*` | `/opt/alt/alt-nodejs22/root/usr/bin/node --v8-pool-size=2 /home/techviqc/apps/mailer/bin/worker.js maintain >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |
| `10` | `3` | `*` | `*` | `*` | `/opt/alt/alt-nodejs22/root/usr/bin/node --v8-pool-size=2 /home/techviqc/apps/mailer/bin/worker.js health >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |
| `40` | `3` | `*` | `*` | `*` | `/bin/sh /home/techviqc/apps/mailer/bin/backup.sh >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |
| `*/5` | `*` | `*` | `*` | `*` | `/bin/sh /home/techviqc/apps/mailer/bin/watchdog.sh >> /home/techviqc/mailer-data/logs/cron.log 2>&1` |

| Worker | Runs | Does |
|---|---|---|
| `send` | every minute | background jobs (imports, checks), moves leads through sequences, sends due emails |
| `inbox` | every 2 min | reads every mailbox over IMAP: replies, bounces, out-of-office |
| `maintain` | every 15 min | out-of-office resumes, A/B winners, warm-up, report rollups |
| `health` | 03:10 daily | DNS and blacklist checks, mailbox guards, data retention |
| `backup.sh` | 03:40 daily | `mysqldump` to `~/mailer-data/backups`, keeps the newest 14 |
| `watchdog.sh` | every 5 min | kills hung worker processes; if `/healthz` fails twice, restarts the web app (same as Stop + Start). Silent when healthy. |

After 3 minutes, **Settings → System status** in the app should show `send` and `inbox` as **OK**.

### 11. Sending domain and mailbox
The sending domain is **`outreach.techviq.com`**, a separate subdomain so outreach can't damage `techviq.com` mail. A fully separate domain protects it even more.
1. DirectAdmin → **E-Mail Manager → DKIM Keys** → enable for the sending domain.
2. DirectAdmin → **DNS Management**: an SPF TXT record (`v=spf1 a mx ip4:<server IP> ~all`) and a DMARC TXT record named `_dmarc` with value `v=DMARC1; p=none; rua=mailto:<your email>`.
3. DirectAdmin → **E-Mail Accounts**: create the sending mailbox.
4. In the app: **Mailboxes → Add mailbox → DirectAdmin preset**, then **Test connection** (SMTP and IMAP must both be green).
5. In the app: **Health & Warm-up → Run checks now**. SPF, DKIM, DMARC, MX and Reverse DNS should all pass.
6. Run a test campaign to your own addresses before any real leads. The steps are in [aboutmailer.md](aboutmailer.md#playbook-test-a-new-mailbox-end-to-end).

---

## Deploying a change
On the PC:
```bash
git add .
git commit -m "Describe the change"
git push
```
Then watch GitHub → **Actions**. Green means it's live.

---

## Server cheat sheet (DirectAdmin Terminal)

| Task | Command |
|---|---|
| Health snapshot (read-only) | `cd ~/apps/mailer && /opt/alt/alt-nodejs22/root/usr/bin/node bin/diagnose.js` (add a campaign id, e.g. `… diagnose.js 3`) |
| Why won't the site start? | `tail -40 ~/apps/mailer/stderr.log` |
| Start the app by hand to see errors | `cd ~/apps/mailer && PORT=3999 timeout 15 /opt/alt/alt-nodejs22/root/usr/bin/node server.js; echo "exit $?"` (`exit 124` after "listening" = healthy) |
| Restart the web app | `pkill -u techviqc -f 'lsnode:/home/techviqc/apps/mailer'`, or **Setup Node.js App → Restart** |
| Cron output | `tail -30 ~/mailer-data/logs/cron.log` |
| Running Mailer processes (with age in seconds) | `ps -u techviqc -o pid,etimes,args \| grep -E 'worker.js\|lsnode' \| grep -v grep` |
| Account resource limits hit? | DirectAdmin → **Resource Usage** (CloudLinux): look for faults in EP, NPROC or memory |
| App logs | `tail -50 ~/mailer-data/logs/app.log` and `~/mailer-data/logs/worker.log` |
| Run a worker now | `cd ~/apps/mailer && /opt/alt/alt-nodejs22/root/usr/bin/node bin/worker.js send` (or `inbox`, `maintain`, `health`) |
| Back up now | `/bin/sh ~/apps/mailer/bin/backup.sh && ls -lh ~/mailer-data/backups/` |
| Show settings without secrets | `grep -vE 'SECRET|KEY|PASSWORD' ~/.mailer.env` |

---

## Problems we hit and how they were fixed

| Symptom | Cause | Fix |
|---|---|---|
| Deploy stuck on **npm test** for 47 minutes; log shows `Cannot find module './data/warmup-templates'` | `.gitignore` had `data/`, which also ignored `src/modules/deliverability/data/`. A failing test then left a DB pool open and the run never exited. | Fixed in the repo: ignore patterns are anchored (`/data/`), tests use `--test-force-exit`, and the workflow has timeouts. |
| Browser shows **"This is a placeholder for the subdomain app.techviq.com"** | DirectAdmin's default `index.html` is served before the Node app. | Rename it (setup step 7). |
| Deploy log ends with `curl: (22) … 503` / "Warm-up request failed" | The app couldn't start (see the next row), or the Node.js app wasn't created yet. | Harmless for the deploy itself. Read `stderr.log`. |
| Site 503; `stderr.log` shows `EACCES: permission denied, mkdir '/home/USER/mailer-data/uploads'` | `~/.mailer.env` still contained the placeholder `USER`. | `sed -i 's#/home/USER/#/home/techviqc/#g' ~/.mailer.env`, then `mkdir -p ~/mailer-data/{logs,uploads,backups}`. Paths may also be written as `~/mailer-data/...`. |
| Campaign launched but emails sat **queued for hours** | Queued emails kept the send time calculated under an older schedule. | Fixed in the app: saving the schedule or settings, launching or resuming now re-times queued emails. |
| **Health & Warm-up** said reverse DNS `server13` "does not resolve back" | The server's own resolver answers with a short internal name. | Fixed in the app: the check falls back to public DNS, which returns the correct full hostname. Nothing to change at the host. |
| A lead added to (or restarted in) a **completed** campaign stayed **Pending** | The engine only processes active campaigns. | Fixed in the app: adding, restarting or resuming leads reopens a completed campaign automatically. |
| After the tab sat idle, the site **kept loading forever** and `send`/`inbox` showed **Not running**. Later the Terminal said `su: cannot create child process: Resource temporarily unavailable`; `cron.log` showed Node crashing with `Assertion failed … uv_thread_create`, and `stderr.log` showed `fork: Resource temporarily unavailable`. | The account hit its CloudLinux process limit (**NPROC counts threads**, and each Node process uses ~10). The web app stops after 5 idle minutes (`lsnode: no request in 300 seconds`) and then couldn't start again. | The host killed the account's processes. Fixed in the app: fewer threads per Node process (`UV_THREADPOOL_SIZE=2`, and `--v8-pool-size=2` in the cron lines), DB connect/acquire timeouts, a 60 s limit per web request, a hard stop for each worker run, `/healthz` checks the database, and `watchdog.sh` (step 10) kills hung workers and restarts the web app. Check limits in DirectAdmin → **Resource Usage**. |
| GitHub warning "Node.js 20 is deprecated" | Older versions of the GitHub actions. | Workflow now uses `actions/checkout@v5` and `actions/setup-node@v5`. |

### Other things that can go wrong

| Symptom | Check |
|---|---|
| `app.techviq.com` redirects to the homepage instead of showing the login | The app UI is only served on the host in `APP_URL`; every other hostname is tracking-only. Check `grep APP_URL ~/.mailer.env` says exactly `https://app.techviq.com`. |
| A `track.` address shows the Mailer login | Old code. Since the host guard change, only `APP_URL` serves the app; deploy the latest version. |
| Domain returns **403** | **Setup Node.js App**: the app must be **Started**, with root `apps/mailer` and startup file `server.js`. |
| `stderr.log`: `Missing required secrets in production` | `~/.mailer.env` is missing one of the four secrets: `grep -cE '^(APP_ENC_KEY\|SESSION_SECRET\|TRACKING_SECRET\|CRON_SECRET)=.+' ~/.mailer.env` must print `4`. |
| `stderr.log`: `Access denied for user` / `ER_BAD_DB_ERROR` | `DB_*` values must match MySQL Management exactly, including the `techviqc_` prefix. |
| Deploy fails at **Upload and restart** with `Connection timed out` | Wrong `SSH_HOST` or `SSH_PORT` secret. |
| Deploy fails with `Permission denied (publickey)` | `SSH_PRIVATE_KEY` was copied incompletely (it needs the BEGIN/END lines), or the `.pub` key isn't in `~/.ssh/authorized_keys`. |
| New code doesn't show after a green deploy | The old process is still running: `ps -u techviqc -o pid=,args= \| grep lsnode \| grep apps/mailer`, then `kill <pid>`. |
| Workers not running (System status shows stale runs) | Each cron command must be on one line with the exact Node path. Run the command by hand to see the error. |
| Emails not sending | Run `bin/diagnose.js`. Look at mailbox status (must be **active**, not warming), **Settings → Sending** (pause switch, caps), and lead `stop` reasons. |
| Replies not showing in the Inbox | Mailbox page → last IMAP sync / IMAP error. Follow-ups are held on purpose while a mailbox hasn't synced for 2 hours. |
| A message shows **needs review** | A worker stopped mid-send. Check the mailbox's Sent folder, then **Settings → System status → Mark sent / Retry**. |
| Backups missing | Run `backup.sh` by hand and read the error; it reads the DB settings from `~/.mailer.env`. |

Warnings in the GitHub log that are harmless: `npm warn deprecated …` (dependencies of the spreadsheet reader), `8 vulnerabilities` from `npm audit` (same source, not exploitable here), and the SSH "post-quantum key exchange" notice (about the host's SSH server).
