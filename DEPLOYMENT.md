# Deployment

Mailer is hosted on DirectAdmin as a Node.js app. GitHub Actions tests it and uploads it over SSH. LiteSpeed runs the uploaded `server.js`. Cron runs the background workers that send email and read replies.

The app stays online without GitHub. A failed deploy, including a failed test, leaves the previous version running.

## How a release works

A push to `main` runs `.github/workflows/deploy.yml`:

1. GitHub checks out the repo with Node.js 22 and runs `npm ci` and `npm test`. A failing test stops the release.
2. `npm ci --omit=dev` keeps only production dependencies. There is no build step. Every dependency is plain JavaScript, so the `node_modules` installed on GitHub runs unchanged on the server.
3. `rsync --delete` uploads the project to `/home/USER/apps/mailer/`. These paths are never uploaded and never deleted on the server: `tmp/`, `stderr.log`, `logs/`, `uploads/`, `backups/`, `data/`, `.env`.
4. `.github/scripts/restart-node.sh` stops the running web process and requests `/healthz`. LiteSpeed starts a fresh process from the new files, and database migrations run as it starts.

The restart script only stops the web process. A cron worker that is sending mail is left to finish its run, and the next cron tick uses the new code.

## One-time setup

### 1. Database

In DirectAdmin open **MySQL Management** and create a database and a user. The panel prefixes both with the account name, for example `USER_mailer`.

MySQL rather than SQLite, because DirectAdmin backs it up, phpMyAdmin can inspect it, and a SQLite file inside the app folder would be deleted by the deploy. Tables are created by migrations when the app starts, so there is no manual step.

### 2. Secrets file

Settings go in **`/home/USER/.mailer.env`**, not on the Node.js app screen. Two reasons:

- The cron workers are separate processes. They never receive the variables typed into **Setup Node.js App**, but they do read this file.
- The file is outside `apps/mailer/`, so `rsync --delete` never removes it.

The web app reads the same file, so there is one place to change a value. Variables set on the Node.js app screen still work and take priority over the file.

Over SSH:

```bash
nano ~/.mailer.env
chmod 600 ~/.mailer.env
```

Minimum contents (the full list is in [.env.example](.env.example)):

```ini
NODE_ENV=production
APP_URL=https://app.yourdomain.com

DB_CLIENT=mysql2
DB_HOST=localhost
DB_PORT=3306
DB_NAME=USER_mailer
DB_USER=USER_mailer
DB_PASSWORD=...

APP_ENC_KEY=...
SESSION_SECRET=...
TRACKING_SECRET=...
CRON_SECRET=...

GLOBAL_HOURLY_CAP=200
GLOBAL_DAILY_CAP=1500

LOG_DIR=/home/USER/mailer-data/logs
UPLOAD_DIR=/home/USER/mailer-data/uploads
BACKUP_DIR=/home/USER/mailer-data/backups
```

Generate each of the four secrets with:

```bash
openssl rand -base64 32
```

**Back up `APP_ENC_KEY` in a password manager.** It encrypts the stored mailbox passwords. If it is lost, every mailbox password has to be entered again.

Set the two caps to your host's outbound email limits. Ask the host for these numbers, and check their terms allow cold outreach.

### 3. Subdomain and SSL

Create the subdomain `app.yourdomain.com` in **Subdomain Management**, then issue a Let's Encrypt certificate for it in **SSL Certificates**.

### 4. Node.js app

Log in as the user that owns the domain, then open **Setup Node.js App**.

| Setting | Value |
| --- | --- |
| Node.js version | 22 |
| Application mode | Production |
| Application root | `apps/mailer` |
| Application URL | `app.yourdomain.com` at `/` |
| Startup file | `server.js` |
| State | Started |

No environment variables are needed on this screen. They come from `~/.mailer.env`.

The panel writes a Passenger block into the subdomain's `.htaccess`. Leave that block in place, and keep only one copy of it. The app files stay outside `public_html`.

Do not click **Run JS Script** or **Run NPM Install**. The deploy uploads `node_modules` itself, and **Run JS Script** runs `npm start` in a different folder from the one GitHub updates.

### 5. GitHub

Push this project to a GitHub repository. Under **Settings → Secrets and variables → Actions**, add the same four secrets your other site uses:

| Secret | Value |
| --- | --- |
| `SSH_HOST` | Server hostname or IP |
| `SSH_USER` | The DirectAdmin account name |
| `SSH_PORT` | The SSH port from the host. It is not 22, and it is not the DirectAdmin panel port. |
| `SSH_PRIVATE_KEY` | Private deploy key installed in `~/.ssh/authorized_keys` for that account |

If Mailer lives on the same DirectAdmin account as another site, the same deploy key works.

Push to `main`, or run the workflow by hand from the **Actions** tab. When it is green, open `https://app.yourdomain.com`. The first visit shows the setup wizard, which creates the owner account.

### 6. Cron jobs

Find the app's Node binary. The **Setup Node.js App** screen shows a `source …/bin/activate` command; the binary sits next to it:

```bash
ls /home/USER/nodevenv/apps/mailer/22/bin/node
```

In DirectAdmin open **Cron Jobs** and add these. **Settings → System status** inside the app prints the same lines with your real paths.

```cron
* * * * *    /home/USER/nodevenv/apps/mailer/22/bin/node /home/USER/apps/mailer/bin/worker.js send     >> /home/USER/mailer-data/logs/cron.log 2>&1
*/2 * * * *  /home/USER/nodevenv/apps/mailer/22/bin/node /home/USER/apps/mailer/bin/worker.js inbox    >> /home/USER/mailer-data/logs/cron.log 2>&1
*/15 * * * * /home/USER/nodevenv/apps/mailer/22/bin/node /home/USER/apps/mailer/bin/worker.js maintain >> /home/USER/mailer-data/logs/cron.log 2>&1
10 3 * * *   /home/USER/nodevenv/apps/mailer/22/bin/node /home/USER/apps/mailer/bin/worker.js health   >> /home/USER/mailer-data/logs/cron.log 2>&1
40 3 * * *   /bin/sh /home/USER/apps/mailer/bin/backup.sh >> /home/USER/mailer-data/logs/cron.log 2>&1
```

| Worker | Every | Does |
| --- | --- | --- |
| `send` | minute | Background jobs (imports, checks), moves leads through sequences, sends due emails |
| `inbox` | 2 minutes | Reads every mailbox over IMAP: replies, bounces, out-of-office |
| `maintain` | 15 minutes | Out-of-office resumes, A/B winners, warm-up, report rollups |
| `health` | daily | DNS and blacklist checks, mailbox guards, data retention |
| `backup.sh` | daily | `mysqldump` to `BACKUP_DIR`, keeps 14 |

Each run stops itself within its time budget, and a lock stops two runs of the same worker overlapping.

If the host only allows a cron every 5 minutes, use `*/5` for `send` and add `SEND_TICK_BUDGET_S=280` to `~/.mailer.env`.

Background work runs from cron, not from timers inside the web app, because LiteSpeed stops the web process when the site is idle.

### 7. Sending domains and mailboxes

For each domain you send from:

1. **DKIM:** DirectAdmin → E-Mail Manager → DKIM → enable. DirectAdmin's selector is `x`, which is Mailer's default.
2. **SPF** must include the server's IP. **DMARC:** start with `v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com`.
3. In Mailer, add the mailbox with **Mailboxes → Add mailbox → DirectAdmin**. It needs only the address and password. Click **Test connection**.
4. New mailboxes start as **warming** and are not used by campaigns for 14 days. Turn on warm-up and let the daily limit ramp up first. An admin can activate a mailbox early from its page.

Use separate outreach domains rather than your main business domain, so a deliverability problem can't affect your normal mail.

## Runtime folders

| Folder | Holds | Set by |
| --- | --- | --- |
| Logs | `app.log`, `worker.log`, `cron.log` | `LOG_DIR` |
| Uploads | CSV/XLSX files while an import runs, rejected-row reports for 7 days | `UPLOAD_DIR` |
| Backups | Nightly database dumps | `BACKUP_DIR` |

Keep them outside `apps/mailer/`, as in the example file. If they are left at their defaults inside the app folder, the deploy still skips them, but they are easier to lose when the folder is replaced by hand.

## When something looks wrong

**The push did not show up on the site.** Open the **Actions** tab. A red run with a failed **npm test** step means nothing was uploaded. A green deploy with old pages means the old process is still in memory. On the server:

```bash
ps -u USER -o pid=,etime=,args= | grep lsnode | grep apps/mailer | grep -v grep
kill PID
```

Then reload `https://app.yourdomain.com`.

**The domain returns 403.** In **Setup Node.js App**, set the app to **Started**. The application root must be `apps/mailer` and the startup file must be `server.js`.

**The site returns 503 or will not start.** Read `/home/USER/apps/mailer/stderr.log`. `Missing required secrets in production` means `~/.mailer.env` is missing or does not set all four secrets. A database error means a `DB_*` value is wrong or the user has no rights on the database.

**SSH from GitHub is refused.** The host firewall or the SSH port changed. Update the `SSH_PORT` secret. The DirectAdmin login port is not the SSH port.

**Emails are not going out.** Open **Settings → System status**:

- A worker marked as not run recently means its cron line is wrong. Run the same command by hand over SSH to see the error.
- **Pause all sending** may be switched on under **Settings → Sending**.
- The mailbox may still be **warming**, **paused** or in **error**. Its page shows why.
- The global hourly or daily cap may be reached.

**Replies are not showing in the Inbox.** The mailbox page shows the last IMAP sync time and the last IMAP error. Campaign follow-ups from a mailbox whose sync is more than 2 hours old are held on purpose, so nobody gets a follow-up after they replied.

**A message is marked "needs review".** A worker stopped in the middle of a send, so it is unknown whether the email went out. It is never resent automatically. Check the mailbox's Sent folder, then click **Mark sent** or **Retry** under **Settings → System status**.

**Backups are missing.** Run `/bin/sh /home/USER/apps/mailer/bin/backup.sh` by hand and read the error. It reads the database settings from `~/.mailer.env`.
