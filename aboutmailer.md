# About Mailer

This guide is for anyone operating Mailer, human or AI agent. It explains what the app does, where every option lives, and the exact steps for common jobs. To install or deploy it, read [deployment.md](deployment.md) instead.

---

## 1. What Mailer is

Mailer is a self-hosted **cold email outreach** app, similar to Reply.io, running at **https://app.techviq.com**. It:

- sends multi-step email **sequences** (campaigns) from your own mailboxes, with waits, Yes/No branches and A/B variants;
- sends on a schedule, in each lead's time zone, within daily limits, with random gaps so sending looks natural;
- reads every mailbox over IMAP to detect **replies, bounces and out-of-office** messages, and stops, pauses or resumes follow-ups automatically;
- collects every reply in one **Inbox**, sorted into categories such as *Interested* or *Not interested*;
- tracks opens, clicks and replies, and reports results per campaign, step, variant, mailbox and team member;
- protects deliverability with warm-up, validation, DNS checks, blacklist monitoring and a suppression list.

### How to operate it
- **There is no public API.** Everything is done in the web UI at https://app.techviq.com. An AI agent must use a browser: log in, click, fill forms. All URLs below are relative to that address.
- **Sign in** at `/login`. Accounts with two-factor authentication need a 6-digit code at `/2fa`.
- **Roles:**
  - **Admin:** everything.
  - **Member:** their own campaigns and leads, and the mailboxes assigned to them.
  - **Viewer:** read-only.
- **Outside integrations** (Zapier, Make, CRMs) receive events through **webhooks**; see [Settings → Webhooks & integrations](#settings).

---

## 2. Key concepts

| Term | Meaning |
|---|---|
| **Lead** | A person to email, identified by email address. Holds standard fields, custom fields and content snippets. |
| **Mailbox** | An email account Mailer sends from (SMTP) and reads replies from (IMAP), e.g. `sam@outreach.techviq.com`. |
| **Campaign** | A sequence, plus its leads, mailboxes, schedule and settings. |
| **Sequence / step** | The flow a lead moves through. Step types: **Email**, **Wait**, **Condition** (Yes/No branch), **Action**, **End**. |
| **Variant** | An alternative version (A–E) of an email step, for A/B tests. |
| **Enrollment** | One lead inside one campaign, with its own status. |
| **Suppression list** | Addresses and domains that are never emailed: unsubscribes, hard bounces, manual blocks. |
| **Warming** | New mailboxes are not used by campaigns for 14 days while their daily volume ramps up. |

### Campaign statuses
| Status | Meaning |
|---|---|
| Draft | Being built; nothing sends. |
| Scheduled | Launched with a future start time. |
| Active | Sending. |
| Paused | Nothing sends; new leads wait as *Not started*. |
| Completed | Every lead has finished. **Adding, restarting or resuming a lead reopens it automatically.** |
| Archived | Hidden and inactive. **Restore** it to use it again. |

### Lead statuses (inside a campaign)
| Status | Meaning |
|---|---|
| Not started (pending) | Waiting for its first email: sending window, daily limits or campaign status. |
| Active / Waiting | In the sequence; waiting for the next send or a wait step. |
| Paused / Paused (OOO) | Paused by hand, or by an out-of-office reply. OOO pauses resume automatically after the return date. |
| Replied | The lead replied; the sequence stopped for them. |
| Meeting booked | Marked as meeting booked; stopped. |
| Bounced | Hard bounce; the address is suppressed. |
| Unsubscribed | Clicked unsubscribe or asked to be removed; suppressed everywhere. |
| Completed | Finished every step. |
| Stopped | Stopped by hand, by an Action step, or because the address was invalid or suppressed. |
| Error | Needs attention, usually a missing variable. Fix it, then **Resume**. |

### Mailbox statuses
| Status | Meaning |
|---|---|
| Warming | New; not used by campaigns until warming ends (14 days) or an admin clicks **Activate now**. |
| Active | Used by campaigns. |
| Paused | Paused by hand, or by a health guard (bounce rate over 5%, or a blacklist listing). |
| Error | Login failed 3 times in a row. Fix the credentials, then **Resume**. |
| Disabled | Switched off. |

### Reply categories
Replies are categorised automatically, and you can change the category in the Inbox:
- **Interested** and **Meeting**: these are the *positive* categories.
- **Not interested**, **Not now**, **Wrong person / referral**, **Unsubscribe request**, **Out of office**, **Auto-reply**, **Left company**, **Bounce**, **Uncategorized**.

An *Unsubscribe request* suppresses the lead automatically.

---

## 3. Navigation map

The sidebar on the left:

| Sidebar item | URL | What's there |
|---|---|---|
| Dashboard | `/` | KPIs (today / 7 days / 30 days), activity chart, campaigns needing attention, mailbox health, inbox counts, getting-started checklist |
| Campaigns | `/campaigns` | All campaigns; create, build, launch and monitor |
| Inbox | `/inbox` | Every reply from every mailbox |
| Leads | `/leads` | All leads; search, filter, bulk actions, lead detail pages |
| Imports | `/imports` | Import leads from CSV, XLSX or a Google Sheet |
| Templates | `/templates` | Reusable email templates and inbox reply snippets |
| Mailboxes | `/mailboxes` | Sending accounts: add, test, configure, warm up |
| Health & Warm-up | `/deliverability` | DNS checks, blacklists, warm-up, seed accounts, placement tests, email validation |
| Suppression list | `/suppressions` | Blocked emails and domains |
| Reports | `/reports` | Performance by campaign, step/variant, mailbox and team, plus timeline; CSV export |
| Settings | `/settings` | Admin settings (see [Settings](#settings)) |

**Top bar:**
- search box (searches leads);
- **New campaign** button;
- Inbox and Notifications (`/notifications`) icons;
- theme toggle.

**User menu (bottom-left):**
- **Account & security** (`/account`: profile, password, 2FA, email notification preferences);
- Notifications;
- Sign out.

---

## 4. Campaigns (`/campaigns`)

**List:** tabs Active / Draft / Paused / Completed / Archived, a search box, and per-campaign stats (leads, sent, replies, positive, bounce rate).

**Create:** `/campaigns/new` → name + description. This creates a **draft** with one empty email step, and opens the Sequence tab.

### 4.1 The campaign page: header and tabs
**Header button**, depending on status: **Review & launch** (draft), **Pause** (active or scheduled), **Resume** (paused), **Restore** (archived).

**⋯ menu:**
- Duplicate (copies the settings, sequence and mailboxes, not the leads);
- Launch checklist;
- Archive;
- Delete. Choose *keep sending history* or *delete everything*, and type the campaign name to confirm.

A blue notice under the header explains what the current status means for sending.

| Tab | URL | Contents |
|---|---|---|
| Overview | `/campaigns/:id` | Key metrics, funnel (enrolled → contacted → opened → clicked → replied → interested → meeting), lead status breakdown, daily chart, 7-day send forecast |
| Sequence | `/campaigns/:id/sequence` | The sequence builder (4.2) |
| Leads | `/campaigns/:id/leads` | Enrolled leads and lead actions (4.3) |
| Schedule | `/campaigns/:id/schedule` | When emails may be sent (4.4) |
| Mailboxes | `/campaigns/:id/mailboxes` | Which mailboxes send for this campaign (4.5) |
| Settings | `/campaigns/:id/settings` | Stop rules, tracking, compliance, A/B (4.6) |
| Launch checklist | `/campaigns/:id/launch` | Pre-flight checks, then **Launch** (4.7) |

### 4.2 Sequence tab: the builder
A vertical flow of steps. Click **+** between steps (or on a branch) and choose **Email**, **Wait**, **Condition**, **Action** or **End**. Each step has a delete button; deleting a Condition asks which branch to keep. Step numbers are kept in order automatically.

**Email step:**
- **Subject.** In a follow-up that replies in the same thread, leave it empty to get "Re: <first subject>".
- **Body.**
- **Format:** *Plain text* (recommended for cold email) or *HTML* (needed for open and click tracking).
- **Thread:** *New thread*, or *Reply in same thread*, which is the default for follow-ups.
- **Opens / Clicks:** per-step tracking overrides (HTML only); by default they follow the campaign setting.
- **Variants A–E:** add, delete, set a weight, switch on or off. A winner badge shows when A/B testing picks one. Per-variant stats (sent, opens, clicks, replies, rates) appear inline.
- **Variable picker:** inserts `{{first_name}}` and other fields. Lint and spam warnings flag broken spintax, too many links, spammy phrases and a missing unsubscribe link.
- **Preview:** shows the email exactly as one chosen lead will receive it, and lists missing variables.
- **Send test:** sends that rendered email to any address. Test sends don't count in stats.

**Wait step:**
- amount, in minutes, hours or days;
- **Business days only**, which skips weekends.

**Condition step** (Yes/No branches):

| Kind | Yes when… |
|---|---|
| Opened an email | the lead opened a chosen (or any earlier) email |
| Clicked a link | the lead clicked, optionally only a URL containing some text |
| Replied | the lead replied (needs "stop on reply" off) |
| Replied with category | the reply's category matches |
| Lead field matches | a lead field equals, contains, is empty or is not empty |
| Has tag | the lead has a tag |

It also has:
- a **window** ("wait up to N hours/days");
- a **mode**: *branch as soon as it happens*, or *decide at the end of the window*;
- **count bots**: off by default, so security scanners don't trigger the Yes branch.

Open-based conditions are unreliable (Apple Mail, plain text), so click or reply conditions work better.

**Action step:** *Add tag*, *Remove tag*, *Move to another campaign*, *Notify campaign owner*, *Stop sequence for this lead*.

### 4.3 Leads tab
**Filter tabs:** All, Active, Waiting, Not started, Paused, OOO, Replied, Meeting, Bounced, Unsubscribed, Completed, Stopped, Error. Plus search.

**Add leads** opens a modal. Choose leads **By tag**, **Search**, **From an import**, or **Paste emails**. Leads already in the campaign, suppressed, or active in another campaign are skipped, and a message explains each skip and when the new leads will start.

**Actions**, per lead (⋯) or in bulk on ticked leads:
- **Pause**, **Resume**, **Stop**;
- **Restart from step N**: sends that step again, even if it was already sent, and reopens a completed campaign;
- **Mark meeting booked**: stops the lead;
- **Mark interested** / **Not interested**: Not interested stops the lead;
- **Remove from campaign**.

### 4.4 Schedule tab
| Field | Meaning |
|---|---|
| Lead's timezone / Fixed timezone | Send in each lead's local time, or in one fixed zone |
| Timezone | The fixed zone, and the fallback for leads without one (IANA name, e.g. `Asia/Karachi`) |
| Days | Which weekdays may send |
| Time windows | One or more windows, e.g. 09:00–11:30 and 13:30–16:30 |
| Random start offset (minutes) | Random delay after a window opens, so sends don't burst |
| Blackout dates | Dates with no sending |
| Start sending at | Delayed start; the campaign shows as *Scheduled* |
| Stop starting new leads after | After this time, only follow-ups continue |
| New leads per day | Daily cap on first emails (0 = only the mailbox limits apply) |
| Ramp (start at / add per day) | Grow the daily new-lead cap gradually |

Saving the schedule re-times emails already queued, so changes apply immediately.

### 4.5 Mailboxes tab
Tick the mailboxes that send for this campaign. Each lead keeps the same mailbox for every step, so follow-ups stay in one thread. Only **Active** mailboxes send.

### 4.6 Settings tab
| Card | Options |
|---|---|
| General | Name, Description |
| Stop rules | *Stop the sequence when the lead replies* (on); *Stop for the whole company on reply*; *On out-of-office reply*: pause until the return date (default), ignore, or stop; *Pause days if no return date* (7); *Stop after soft bounces* (3) |
| Deliverability & data | *Skip leads already active in another campaign*; *Validate each address before its first email*; *Send to*: valid only / valid + risky (default) / all except invalid; *If a lead is missing a variable*: skip and flag (default) or send with blank; *Max emails per recipient domain / day* (10); *If a lead's mailbox becomes unavailable*: hold or reassign |
| Tracking | *Track opens*, *Track link clicks* (HTML steps only) |
| Unsubscribe & compliance | *Require an opt-out in the first email*; *Add List-Unsubscribe headers (one-click)*; *Unsubscribe link text*; *Footer* |
| A/B testing | *Automatically pick a winner*; *Winning metric* (reply rate default); *Confidence*; *Min. delivered per variant*; *Decide anyway after* |
| Copies | CC, BCC |

### 4.7 Launch checklist
It checks four things:
- at least one active mailbox;
- every email step has content;
- no broken templates or missing variables;
- an unsubscribe link in the first email, a valid sending window, healthy DNS, and enrolled leads.

**Errors block the launch; warnings must be ticked to continue.** Then click **Launch**. With a future start time, the campaign becomes *Scheduled*.

---

## 5. Inbox (`/inbox`)
**Three panes:** filters, the thread list, and the conversation with the lead panel.

**Filters:** mailbox, campaign, category, status (unread / read / needs review / archived), assigned to me / unassigned, date range, and search. The list refreshes every 60 seconds. Bounce threads only show under the *Bounce* category.

**Thread actions:**
- set the category (one click, or keys 1–9);
- mark read or unread; archive or unarchive;
- assign to a teammate;
- pause, resume or stop the lead, or mark a meeting booked;
- add an internal note; add or remove tags;
- **Reply** (sent from the same mailbox, in the same thread; **Ctrl+Enter** sends; snippets available);
- **Forward**;
- for out-of-office replies that name a colleague, **Add as new lead to this campaign**.

**Keyboard:** `j` / `k` next / previous, `e` archive, `r` reply, `1`–`9` category, `/` search, `Esc` close.

---

## 6. Leads (`/leads`)
**List:** search (email, name, company), with filters for tag, status (active / bounced / unsubscribed / suppressed), validation (valid / risky / invalid / unknown), campaign and owner (admins).

**Bulk actions** on ticked rows or the whole filtered set:
- add to campaign;
- add or remove a tag;
- validate;
- export CSV;
- suppress;
- delete.

**New lead:** `/leads/new`, optionally enrolled straight into a campaign.

**Lead page:** `/leads/:id`
- edit fields, including custom and content fields;
- tags;
- campaign enrollments, each with pause / resume / stop / meeting;
- an activity timeline of every email, open, click, reply and status change;
- notes;
- **Re-validate** and **Unsubscribe**;
- **Export data** (JSON, for privacy requests);
- **Erase**: deletes everything about the lead but keeps the address suppressed;
- **Delete**.

---

## 7. Imports (`/imports`)
1. **Import leads** (`/imports/new`): upload a CSV or XLSX (max 20 MB), or paste a Google Sheet link (**File → Share → Publish to web → CSV**, or a normal share link). `/imports/sample.csv` downloads an example file.
2. **Map columns:** each column becomes one of:
   - a **standard field** (email, first name, last name, company, title, website, phone, city, country, timezone, LinkedIn);
   - a **Custom field (variable)**;
   - a **Content snippet (spintax allowed)**;
   - a **Step N subject / Step N body** override;
   - ignored.

   Common headers are detected automatically, including `step1_subject` and `Step 2 Body`. Mappings can be saved as presets.
3. **Options:**
   - import into the lead list with a tag, **or straight into a campaign**;
   - update existing leads, or skip them;
   - skip leads active in another campaign;
   - validate after import;
   - re-sync a Google Sheet every few hours.
4. **Run:** a progress bar, then a summary (imported, updated, duplicates, invalid, suppressed, skipped). Rejected rows can be downloaded as CSV.

**CSV example:**
```csv
email,first_name,company,pain_point,icebreaker,step1_subject,step1_body
jane@acme.com,Jane,Acme,manual invoicing,"Loved your OpsConf talk","Quick question, {{first_name}}",
```
- `pain_point` becomes `{{pain_point}}`;
- `icebreaker` (content snippet) may contain `{spin|tax}` and `{{variables}}`;
- `step1_subject` / `step1_body` replace that step's subject or body **for that lead only**; empty cells use the campaign's text.

---

## 8. Templates (`/templates`)
Reusable **email templates** (subject + body), and **snippets** for inbox replies. Each can be personal or shared with the team. In the sequence builder they're used through "use template".

---

## 9. Mailboxes (`/mailboxes`)
**List:** grouped by domain, showing status, sent today vs limit, warm-up stage, health score and last IMAP sync.

**Add mailbox** (`/mailboxes/new`):

| Preset | What you enter |
|---|---|
| **DirectAdmin** | Email and password only (`mail.<domain>`, 465 SSL / 993 TLS) |
| **Gmail / Workspace** | Address and app password |
| **Generic SMTP/IMAP** | All server details |
| Microsoft 365 / Outlook.com | Not supported yet (needs OAuth2) |

Always click **Test connection** (SMTP and IMAP) before saving. **Bulk add** (`/mailboxes/bulk`) takes a CSV of `email,password`.

**Mailbox page tabs:**
- **Overview:** stats, chart, health breakdown, recent errors.
- **Settings:**
  - display name, daily limit, min/max gap between sends, weight, timezone;
  - signature (HTML and text), reply-to, save sent copies to the Sent folder;
  - ramp-up (start, step), warm-up on/off and target.
- **Connection:** change credentials (blank keeps the stored password), test again.
- **Access:** which members may use it (admins).

**Status buttons:** **Activate now** (skip warming), **Pause**, **Resume**, **Restart warming period**, **Disable**. Plus Delete.

---

## 10. Health & Warm-up (`/deliverability`)
| Page | URL | Purpose |
|---|---|---|
| Overview | `/deliverability` | One card per sending domain with health score, SPF / DKIM / DMARC / MX / reverse DNS / tracking status and blacklist status. **Run checks now.** |
| Domain | `/deliverability/domains/:id` | Every check explained, with copy-paste DNS fixes. Live authentication test, tracking domain setup + **Verify**, domain daily cap, DKIM selector (`x` on DirectAdmin). |
| Blacklists | `/deliverability/blacklists` | IP and domain listings, history, delisting links. **Run check now.** |
| Warm-up | `/deliverability/warmup` | Per mailbox: enable, target per day, ramp day, sent and received, inbox vs spam rate |
| Seed accounts | `/deliverability/seeds` | Your own Gmail or Yahoo test inboxes (IMAP app password) used by warm-up and placement tests |
| Placement tests | `/deliverability/placement` | Send a test to every seed inbox and see Inbox / Promotions / Spam per provider |
| Validate | `/deliverability/validate` | Check a pasted list of addresses (valid / risky / invalid) |

The **health score** (0–100) combines DNS, blacklists, bounce rate, unsubscribe rate and inbox placement. A guard pauses any mailbox with a 7-day bounce rate above 5% or a blacklist listing.

---

## 11. Suppression list (`/suppressions`)
Emails and whole domains that are never emailed. It's filled automatically (unsubscribes, hard bounces, "remove me" replies, erased leads) or by hand: add single entries or paste many, import or export CSV. Only admins can remove entries, and erased addresses can't be removed.

---

## 12. Reports (`/reports`)
**Tabs:** **Campaigns**, **Steps & variants**, **Mailboxes**, **Team** (includes reply handling time), **Timeline**.

**Filters:** date range (presets or custom), campaign, variant, mailbox, user.

**Exports:** **Export CSV** on every tab, and a per-campaign lead activity CSV.

| Metric | Definition |
|---|---|
| Sent | Accepted by the mail server |
| Delivered | Sent minus bounces |
| Bounce rate | Bounces ÷ sent |
| Open rate | Unique human opens ÷ delivered (HTML tracked only; Apple proxy opens shown separately) |
| Click rate | Unique human clicks ÷ delivered |
| Reply rate | Leads with a real reply ÷ leads contacted (the most reliable metric) |
| Positive reply rate | Interested + Meeting ÷ leads contacted |

Report days are UTC.

---

## 13. Settings (`/settings`, admins) <a id="settings"></a>
| Tab | URL | Options |
|---|---|---|
| General | `/settings/general` | Company name, postal address (email footers), homepage URL, default timezone, **system mailbox** (password resets and notifications), send test email |
| Sending | `/settings/sending` | **Pause all sending** (emergency stop), global hourly and daily caps (the host's limits), IMAP stale hours |
| Team | `/settings/team` | Invite users (copyable link + email), change role, deactivate or reactivate, password-reset link, resend invite, delete |
| Security | `/settings/security` | Require 2FA for everyone |
| Reply categories | `/settings/categories` | Phrases per category, confidence threshold, custom categories, reset to defaults |
| Webhooks & integrations | `/settings/integrations` | Webhooks (events: reply received, reply categorized, lead status changed, meeting booked; signed with HMAC; **send test**), **meeting webhook URL** for Cal.com / Calendly / Zapier (stops a lead when they book) |
| Data retention | `/settings/retention` | How long events, message bodies and logs are kept |
| Audit log | `/settings/audit` | Who did what, and when |
| System status | `/settings/status` | Worker health, job queue, failed jobs (retry / delete), **messages needing review** (Mark sent / Retry), errors, DB size, cron lines |

---

## 14. Template syntax (subjects and bodies)
| Syntax | Example | Result |
|---|---|---|
| Variable | `{{first_name}}` | `Jane` |
| Fallback | `{{first_name \| "there"}}` | `there` when empty |
| Spintax | `{Hi\|Hello\|Hey}` | one option, fixed per lead and step |
| Nested spintax | `{Hi\|Hello {there\|friend}}` | e.g. `Hello friend` |
| Conditional | `{{#if company}}at {{company}}{{/if}}` | included only when set |
| If / else | `{{#if title}}As {{title}}{{else}}As a leader{{/if}}` | |
| Literal brace | `\{` `\}` | `{` `}` |

**Lead variables:** `email`, `first_name`, `last_name`, `full_name`, `company`, `title`, `website`, `phone`, `city`, `country`, `linkedin_url`, `timezone`, `domain`, plus every custom field and content snippet (snake_case column names).

**System variables:** `sender_name`, `sender_first_name`, `sender_email`, `signature`, `unsubscribe_link`, `unsubscribe_url`, `day_of_week`, `greeting_time` (morning / afternoon / evening, in the lead's time), `company_name`, `company_address`.

**The first email must contain `{{unsubscribe_link}}`** unless that rule is switched off in campaign settings. A variable used without a fallback is *required*: by default, leads missing it are flagged as **Error** rather than emailed.

---

## 15. Things Mailer does automatically
- **Reply:** stops that lead's sequence; the reply lands in the Inbox, categorised. *Interested* and *Meeting* replies notify the campaign owner.
- **Out-of-office:** pauses the lead until the return date plus 1 business day (or 7 days), then resumes.
- **Hard bounce:** stops the lead and suppresses the address. **Soft bounce:** retries after 15 minutes, 1 hour, then 4 hours.
- **Unsubscribe link or "remove me" reply:** suppresses the address everywhere, immediately.
- **New mailboxes** stay *warming* for 14 days, and daily limits ramp up gradually.
- **Health guards** pause mailboxes with high bounce rates or blacklist listings, and notify admins.
- **Follow-ups wait** while a mailbox's inbox hasn't been checked for 2 hours, so nobody gets a follow-up after replying.
- **Interrupted sends are never repeated automatically.** They appear under Settings → System status for review.
- **A completed campaign reopens** when leads are added, restarted or resumed.
- **Changing a campaign's schedule or status** re-times its queued emails.

---

## 16. Playbooks

### Playbook: launch a new campaign
1. **Campaigns → New campaign**, enter a name, click Create.
2. **Sequence:** write Email 1 (subject, body with `{{first_name}}` and `{{unsubscribe_link}}`). Add **Wait** (e.g. 3 business days), then **Email** (a follow-up in the same thread). Repeat as needed.
3. Click **Preview** on each email and check it with a real lead. Use **Send test** to your own inbox.
4. **Schedule:** set the timezone mode, days, windows and new leads per day.
5. **Mailboxes:** tick one or more **Active** mailboxes.
6. **Settings:** check the stop rules and tracking (plain text with no open tracking is best for deliverability).
7. Add leads, either through **Imports** (target this campaign) or **Leads tab → Add leads**.
8. **Launch checklist:** fix any errors, tick the warnings, click **Launch**.
9. Watch **Overview** and **Leads**. The first emails go out within minutes when inside the window.

### Playbook: add leads to an existing campaign
**Imports → Import leads**, then set the target to the campaign. Or open the campaign → **Leads → Add leads** (by tag, search, import or pasted emails). Completed campaigns reopen automatically; paused or draft ones keep the leads waiting until resumed or launched.

### Playbook: daily reply handling
1. Open **Inbox**, filtered to **Unread**.
2. For each thread, confirm or fix the category (keys 1–9). Reply with **r**.
3. Interested lead: reply, and **Mark meeting booked** once booked.
4. Wrong person: use the referral contact (**Add as new lead**). Not interested: archive (**e**).
5. Check the **Needs review** filter for low-confidence matches.

### Playbook: test a new mailbox end to end
1. **Mailboxes → (mailbox) → Activate now**, for the test only.
2. Import a CSV with 2–3 of your **own** inboxes (one Gmail), plus a fake address such as `no-such-user-xyz@gmail.com`, into a new test campaign.
3. Build the sequence: Email 1 (with `{{unsubscribe_link}}`), Wait 10 minutes, Email 2. Schedule: all days, 00:00–23:59, random offset 0. Attach the mailbox. Launch.
4. Check:
   - Email 1 arrives (inbox, not spam);
   - the fake address shows **Bounced**;
   - a reply from one inbox appears in **Inbox** within about 2 minutes, and that lead shows **Replied** and never gets Email 2;
   - the other inbox gets Email 2 in the same thread;
   - the unsubscribe link shows **Unsubscribed**.
5. Afterwards: archive the test campaign, set the mailbox to **Restart warming period** with warm-up on, and remove your own addresses from the **Suppression list** if you want to reuse them.

### Playbook: A/B test subject lines
On the email step, add variant **B** with a different subject and keep equal weights. Optionally, in **Settings → A/B testing**, switch on *Automatically pick a winner* (reply rate, 90% confidence, at least 100 delivered each). Compare results in the step's inline stats or **Reports → Steps & variants**.

### Playbook: emergency stop
**Settings → Sending → Pause all sending.** Every campaign stops sending at once, and queued emails wait. To stop one campaign only, use **Pause** on that campaign.

### Playbook: a campaign isn't sending
1. **Campaign Leads tab:** which status are the leads in? *Error* leads show the reason (usually a missing variable); fix it and **Resume**.
2. **Campaign status** must be Active (see the blue notice under the header).
3. **Mailboxes tab:** is at least one mailbox **Active**, not Warming, Paused or Error? The mailbox page shows the last error.
4. **Schedule:** is *now* inside a window on an allowed day, and is the daily new-lead cap used up?
5. **Settings → Sending:** is *Pause all sending* on? Are the global caps reached?
6. **Settings → System status:** is the `send` worker running OK?
7. Server-side detail: run `bin/diagnose.js` (see [deployment.md](deployment.md#server-cheat-sheet-directadmin-terminal)).

---

## 17. Rules for agents operating Mailer
1. **Never email anyone who isn't a legitimate B2B prospect**, and never remove addresses from the Suppression list unless told to.
2. **Always Preview and Send test** before launching, and keep `{{unsubscribe_link}}` in the first email.
3. **Respect warming.** Don't click **Activate now** on a new mailbox for real outreach; it's for a supervised test only.
4. **Keep volumes low:** 20–30 new leads per mailbox per day until reply and bounce rates are healthy. Don't raise caps above the host's limits (Settings → Sending).
5. **Don't delete campaigns, leads or mailboxes**, or change Settings (Team, Security, Sending, Retention), unless explicitly asked. Prefer **Pause** or **Archive**, which can be undone.
6. **Treat replies as private.** Don't copy reply contents outside Mailer unless asked.
7. **If bounce rate goes over 3%,** or a mailbox is paused by a health guard, stop and report instead of retrying.
8. **When unsure where something is,** use the URLs in this file. Every list page has search and filters.
