# Mailer: self-hosted cold email outreach

Mailer sends multi-step cold email sequences from your own mailboxes. It is built to run for free on DirectAdmin shared hosting (Node.js app + MySQL + cron).

It covers:

- **Sequences:** multi-step emails with automatic follow-ups that stop on reply, bounce, unsubscribe or a booked meeting.
- **Branching:** Yes/No paths based on opened, clicked, replied, reply category, lead field or tag.
- **A/B testing:** up to 5 variants per step, with optional automatic winner selection (z-test).
- **Scheduling:** sending windows in each lead's time zone, business days, blackout dates and random start offsets.
- **Limits and throttling:** caps per mailbox, per domain, per campaign, per recipient domain and globally (hourly/daily), plus random gaps between sends and a gradual ramp-up.
- **Mailbox rotation** with a sticky sender, so all follow-ups come from the same mailbox and thread.
- **Personalization:** variables with fallbacks, `{spin|tax}`, `{{#if}}` blocks, and per-lead content or whole-step overrides taken from your CSV or Google Sheet.
- **Reply handling:** replies, bounces (DSN) and out-of-office messages are detected over IMAP. Out-of-office pauses the lead and resumes it after the return date.
- **Unified inbox:** replies are sorted into categories automatically, and you can answer them from the inbox through the same mailbox.
- **Tracking:** open, click and reply tracking, with bot and proxy filtering and custom tracking domains.
- **Deliverability:** email validation, SPF/DKIM/DMARC/MX/PTR checks, blacklist monitoring, warm-up, inbox placement tests and a health score.
- **Reports:** per campaign, step/variant, mailbox and team member, with CSV export.
- **Team:** roles (admin/member/viewer), 2FA, audit log, webhooks and data retention.

The project has three guides:

- [aboutmailer.md](aboutmailer.md): what Mailer does and where every option is. Read this before operating the app, whether you're a person or an AI agent.
- [deployment.md](deployment.md): how it's deployed (GitHub Actions → DirectAdmin), server commands and troubleshooting.
- [SRS.md](SRS.md): the original requirements.

---

## 1. Run locally (development)

Requirements: Node.js 22+. MySQL is not needed: locally the app uses SQLite (`data/dev.sqlite3`).

```bash
npm install
npm run migrate
npm run seed:demo      # optional: demo data (login demo@example.com / demo-password-123)
npm run dev            # http://localhost:3000
npm run worker:all     # in a 2nd terminal: runs all background workers on their intervals
```

If you skip the demo seed, the first visit opens the **setup wizard**, which creates the owner account.

Tests (in-memory SQLite, no network):

```bash
npm test
```

---

## 2. Deploy on DirectAdmin

Production runs on DirectAdmin: GitHub Actions tests the code and uploads it over SSH, LiteSpeed runs `server.js`, and cron runs the workers. The full guide is in [deployment.md](deployment.md). In short:

1. Create a MySQL database, and put all settings in **`~/.mailer.env`** on the server. The cron workers can't see variables set in the Node.js app panel, and `rsync --delete` would remove a `.env` inside the app folder.
2. **Setup Node.js App:** root `apps/mailer`, startup file `server.js`, Node 22.
3. Add the `SSH_*` secrets to the GitHub repo and push to `main`. Each push runs the tests, uploads the app and restarts it.
4. Add the cron lines shown in **Settings → System status**.

Before you start, ask your host for their outbound email limits and whether they allow cold outreach. Use separate outreach domains, not your main business domain.

---

## 3. How it works

```
Browser ──HTTPS──▶ Express app (LiteSpeed)       Recipients ──▶ /o /c /u (tracking & unsubscribe)
                        │
                        ▼
                 MySQL / MariaDB ◀── cron: worker send     (jobs + sequencer + SMTP dispatch)
                                  ◀── cron: worker inbox    (IMAP: replies, bounces, OOO)
                                  ◀── cron: worker maintain (OOO resume, A/B winners, warm-up, rollups)
                                  ◀── cron: worker health   (DNS, blacklists, guards, retention)
```

- **Short-lived workers:** LiteSpeed may stop an idle web process at any time, so all background work runs from cron. Each run is bounded by a time budget and protected by a DB lock.
- **No duplicate sends:** a message goes `queued → sending → sent`. If a worker dies mid-send, the message becomes `uncertain` and is **not** resent automatically.
- **Portable storage:** timestamps are epoch milliseconds (UTC) and JSON is stored as text. The same code runs on MySQL and SQLite.

### Project layout

```
server.js              web entry (LiteSpeed / Setup Node.js App startup file)
.github/               deploy workflow (test → rsync over SSH → restart) and restart script
bin/worker.js          cron entry: send | inbox | maintain | health | loop
bin/migrate.js         migrations
bin/backup.sh          nightly mysqldump with 14-day retention
bin/seed-demo.js       demo data for local development
bin/diagnose.js        read-only health snapshot (campaigns, mailboxes, leads, workers)
migrations/            Knex migrations
src/config.js          configuration (.env)
src/db.js              Knex + helpers
src/lib/               pure helpers: template engine, scheduling/timezones, crypto, tokens, html, email, geo
src/services/          shared domain services: render, mail, leadState, enrollment, suppression, jobs, notify, settings, access…
src/modules/           feature modules: auth, engine, campaigns, inbox, leads, mailboxes, deliverability, tracking, reports, settings
src/web/               Express app, middleware, view helpers, session store
views/                 EJS templates (layout + per-module)
public/                CSS design system, client JS (htmx + vanilla, CSP-safe)
test/                  node:test suites (in-memory SQLite)
```

### Security

- **Stored secrets:** mailbox and seed passwords, TOTP secrets and webhook secrets are encrypted with AES-256-GCM using `APP_ENC_KEY`.
- **Web hardening:** strict CSP (no inline scripts, no eval), Helmet headers, CSRF tokens, HTTP-only SameSite cookies, login rate limiting, bcrypt password hashes and optional or mandatory TOTP 2FA.
- **Public URLs:** tracking and unsubscribe links carry HMAC-signed tokens and contain no personal data. IP addresses are stored only as hashes.
- **Access control:** roles are checked on the server for every request, and admin actions go to the audit log.

---

## 4. Known limitations

- **IMAP code untested against a live server.** The inbox sync, warm-up engagement and placement-test collection are tested with recorded `.eml` samples, not a live IMAP server. Before your first campaign, connect a real mailbox, send yourself a test email, reply to it, and confirm the reply shows up in the Inbox within a couple of minutes.
- **Microsoft 365 / Outlook.com** need OAuth2, which isn't implemented yet. DirectAdmin, Gmail/Workspace (app password) and any standard SMTP/IMAP provider work.
- **Warm-up only uses your own mailboxes.** It sends between them and to seed accounts you add; there's no commercial warm-up network behind it. See SRS §4.19.
- **Messages marked `uncertain`** (the worker died mid-send) block that lead's next step until reviewed. Find them in Settings → System status. This is deliberate, so a lead never receives a duplicate.
- **The sequence builder only creates trees.** Branches can't be re-joined from the UI.
- **Reports use UTC days.**
- **`npm audit` warnings** come from `exceljs` dependencies. They don't affect how this app reads uploaded spreadsheets, which is in memory with no extraction to disk.

---

## 5. Compliance

Each email can include an unsubscribe link, and the RFC 8058 one-click `List-Unsubscribe` header is on by default. Unsubscribes take effect immediately and apply globally. You can export or erase a lead's data from its lead page; an erased address stays on the suppression list so it is never contacted again. You are responsible for having a lawful basis to contact each lead, and for following your host's terms and the anti-spam laws in your recipients' countries.
