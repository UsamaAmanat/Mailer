# Software Requirements Specification (SRS)

## Self-Hosted Cold Email Outreach Platform ("Mailer")

| Item | Value |
|---|---|
| Document version | 1.0 |
| Date | 2026-12-12 |
| Status | Draft for review |
| Target deployment | Existing DirectAdmin shared hosting (Node.js app + MySQL/MariaDB + cron). No extra paid services. |

---

## Table of Contents

1. [Introduction](#1-introduction)
2. [Overall Description](#2-overall-description)
3. [System Architecture](#3-system-architecture)
4. [Functional Requirements](#4-functional-requirements)
   - 4.1 [Authentication, Users and Roles](#41-authentication-users-and-roles)
   - 4.2 [Sending Accounts (Mailboxes)](#42-sending-accounts-mailboxes)
   - 4.3 [Lead Import (CSV / XLSX / Google Sheet)](#43-lead-import-csv--xlsx--google-sheet)
   - 4.4 [Templates, Variables and Spintax](#44-templates-variables-and-spintax)
   - 4.5 [Campaigns and Multi-Step Sequences](#45-campaigns-and-multi-step-sequences)
   - 4.6 [Branching](#46-branching)
   - 4.7 [A/B Testing](#47-ab-testing)
   - 4.8 [Scheduling, Time Zones, Limits and Throttling](#48-scheduling-time-zones-limits-and-throttling)
   - 4.9 [Mailbox Rotation](#49-mailbox-rotation)
   - 4.10 [Sending Engine](#410-sending-engine)
   - 4.11 [Inbound Processing: Replies, Bounces, Auto-Replies](#411-inbound-processing-replies-bounces-auto-replies)
   - 4.12 [Automatic Stop Rules](#412-automatic-stop-rules)
   - 4.13 [Out-of-Office Detection, Pause and Resume](#413-out-of-office-detection-pause-and-resume)
   - 4.14 [Reply Categorization](#414-reply-categorization)
   - 4.15 [Unified Inbox](#415-unified-inbox)
   - 4.16 [Open, Click and Reply Tracking](#416-open-click-and-reply-tracking)
   - 4.17 [Custom Tracking Domain](#417-custom-tracking-domain)
   - 4.18 [Email Validation](#418-email-validation)
   - 4.19 [Email Warm-Up](#419-email-warm-up)
   - 4.20 [Deliverability Health Checks](#420-deliverability-health-checks)
   - 4.21 [Blacklist Monitoring](#421-blacklist-monitoring)
   - 4.22 [Inbox Placement Tests](#422-inbox-placement-tests)
   - 4.23 [Unsubscribe and Suppression](#423-unsubscribe-and-suppression)
   - 4.24 [Reports and Dashboards](#424-reports-and-dashboards)
   - 4.25 [Notifications](#425-notifications)
   - 4.26 [Settings, Audit Log, Backup and Export](#426-settings-audit-log-backup-and-export)
5. [Data Model](#5-data-model)
6. [External Interfaces](#6-external-interfaces)
7. [Non-Functional Requirements](#7-non-functional-requirements)
8. [Deployment (Zero-Cost)](#8-deployment-zero-cost)
9. [Compliance and Acceptable Use](#9-compliance-and-acceptable-use)
10. [Risks and Mitigations](#10-risks-and-mitigations)
11. [Delivery Phases](#11-delivery-phases)
12. [Open Questions](#12-open-questions)
13. [Appendices](#13-appendices)

---

## 1. Introduction

### 1.1 Purpose

This document specifies the requirements for **Mailer**, a self-hosted cold email outreach platform. It defines what the system must do, the constraints it runs under and how it will be deployed at zero extra cost on existing DirectAdmin hosting. It is the reference for design, implementation, testing and acceptance.

### 1.2 Scope

Mailer lets a small team:

- Import leads, including per-lead email content and metadata, from CSV, XLSX or a Google Sheet.
- Connect sending mailboxes over SMTP/IMAP, mainly the DirectAdmin-hosted mailboxes.
- Build multi-step, branching email sequences with A/B variants, variables and spintax.
- Send on a schedule that respects the contact's time zone, sending windows, daily limits and natural throttling.
- Detect replies, bounces and out-of-office messages automatically, and stop, pause or resume follow-ups.
- Manage all replies in a single unified inbox with automatic categorization.
- Track opens, clicks and replies, and report per step, sequence, variant, mailbox and team member.
- Protect deliverability with warm-up, mailbox rotation, email validation, DNS and health checks, blacklist monitoring and inbox placement tests.

**Out of scope:** LinkedIn, calls, SMS and WhatsApp channels; a B2B contact database; Chrome extensions; AI SDR agents; CRM sync; billing and multi-tenant SaaS. See §2.6.

### 1.3 Definitions

| Term | Meaning |
|---|---|
| **Lead / Contact** | A person to be emailed, identified by email address. |
| **Mailbox** | A sending account (SMTP for sending, IMAP for reading replies). |
| **Campaign** | A sequence plus its leads, mailboxes, schedule and settings. |
| **Sequence** | The ordered or branching flow of steps a lead moves through. |
| **Step / Node** | One element of a sequence: Email, Wait, Condition, Action or End. |
| **Variant** | An alternative version (subject and/or body) of an Email step, used for A/B testing. |
| **Enrollment** | One lead's progress through one campaign (`campaign_leads` row). |
| **Tick** | One run of a cron-triggered worker. |
| **Hard bounce** | Permanent failure (5.x.x), e.g. the mailbox does not exist. |
| **Soft bounce** | Temporary failure (4.x.x), e.g. the mailbox is full or greylisted. |
| **OOO** | Out-of-office or other auto-reply. |
| **Spintax** | Syntax for random text alternatives, e.g. `{Hi|Hello|Hey}`. |
| **Suppression list** | Addresses or domains that must never be emailed. |
| **DNSBL** | DNS-based blacklist (RBL). |
| **Seed account** | A mailbox the user owns at Gmail, Outlook or Yahoo, used for placement tests and warm-up. |

### 1.4 Priority Levels

Each requirement is tagged:

- **M (Must):** required for the release phase it belongs to.
- **S (Should):** important; may slip one phase.
- **C (Could):** nice to have.

### 1.5 References

- RFC 5321 (SMTP), RFC 5322 (message format), RFC 3501 / 9051 (IMAP)
- RFC 3464 (Delivery Status Notifications), RFC 3834 (auto-submitted responses)
- RFC 2369 and RFC 8058 (List-Unsubscribe and one-click unsubscribe)
- RFC 7208 (SPF), RFC 6376 (DKIM), RFC 7489 (DMARC)
- Gmail and Yahoo bulk sender requirements (authentication, one-click unsubscribe, spam rate under 0.3%)

---

## 2. Overall Description

### 2.1 Product Perspective

Mailer is a standalone web application with background workers. It uses the user's own infrastructure:

- **DirectAdmin mail server:** SMTP for sending and IMAP for reading replies and bounces.
- **DirectAdmin Node.js hosting** (CloudLinux "Setup Node.js App" / Passenger) for the web app.
- **DirectAdmin MySQL/MariaDB** for storage.
- **DirectAdmin cron jobs** for background processing.
- **DirectAdmin Let's Encrypt** for free SSL on the app and tracking subdomains.

### 2.2 Primary Workflow

```
1. Admin connects mailboxes (SMTP + IMAP credentials)  →  health check runs
2. User uploads CSV/XLSX or links a Google Sheet       →  columns mapped, leads validated, deduplicated
3. User builds a sequence (steps, waits, branches, variants)
4. User picks mailboxes, schedule, limits             →  launches campaign
5. Worker (cron) schedules and sends emails with throttling
6. Worker polls IMAP → detects replies / bounces / OOO → stops, pauses or resumes leads
7. Replies appear in the Unified Inbox, auto-categorized; user replies from there
8. Reports show performance per step / variant / sequence / mailbox / member
```

### 2.3 User Classes

| Role | Description | Permissions |
|---|---|---|
| **Owner/Admin** | Sets up the system, mailboxes and team. | Everything, including settings, users, all campaigns and mailboxes, and data deletion. |
| **Member** | Runs their own outreach. | Create and manage their own campaigns and imports, use mailboxes assigned to them, see their own inbox threads and reports. |
| **Viewer** | Manager or client. | Read-only access to reports and campaigns they are granted. |

### 2.4 Operating Environment

- **Server:** DirectAdmin shared hosting running Linux, with the CloudLinux Node.js selector.
- **Runtime:** Node.js 22 LTS or 24 LTS, whichever the hosting selector offers. Node 20 has been end-of-life since April 2026.
- **Database:** MariaDB 10.6+ or MySQL 8.0+. Older versions (MariaDB 10.3+, MySQL 5.7) are acceptable because the design does not need `SKIP LOCKED` (see §3.4).
- **Client:** current Chrome, Edge, Firefox and Safari on desktop. The UI must be usable on tablets; on mobile, at least the Inbox and Reports must work.

### 2.5 Design Constraints

| ID | Constraint |
|---|---|
| CON-1 | **Zero extra cost:** only free, open-source software, plus hosting the user already pays for. No paid SaaS, APIs or Redis. |
| CON-2 | **No always-on process is guaranteed:** Passenger may stop the web process when it is idle. All background work must run from **cron-triggered short-lived worker runs**. |
| CON-3 | Shared hosting enforces CPU, memory (often 1 GB), process count and execution-time limits. Worker runs must be bounded (default time budget: 50 s for a 1-minute cron). |
| CON-4 | The hosting provider may enforce **outbound email limits** (per hour or day, per account or domain). The system must have a configurable global cap that is never exceeded. |
| CON-5 | Native-compiled npm modules may fail to build on shared hosting. Prefer pure-JS dependencies (e.g. `bcryptjs` over `bcrypt`, `mysql2` over native drivers). |
| CON-6 | No build step on the server. The frontend is server-rendered, or prebuilt locally and uploaded as static files. |

### 2.6 Explicitly Out of Scope (v1)

- Channels other than email (LinkedIn, phone, SMS, WhatsApp).
- Lead database, email finder or Chrome extension.
- CRM integrations. Possible later through the outbound webhooks in §4.25.
- AI-generated copy or an AI SDR. An optional bring-your-own-key AI classifier is specified as **C** in §4.14.
- Billing, public sign-up and multi-tenant SaaS.

### 2.7 Assumptions and Dependencies

- A-1: The user controls DNS for each sending domain, so SPF, DKIM, DMARC and tracking subdomains can be set.
- A-2: DirectAdmin mailboxes support SMTP AUTH (465/587) and IMAP (993) from the same server.
- A-3: The hosting plan allows cron jobs at least every 5 minutes, ideally every minute.
- A-4: The hosting provider's terms of service allow the intended sending volume and type. **This must be confirmed (see §10, R-1).**
- A-5: Leads are B2B contacts with a lawful basis for contact (see §9).

---

## 3. System Architecture

### 3.1 Component Overview

```
                    ┌────────────────────────────────────────────┐
                    │             DirectAdmin Hosting             │
                    │                                             │
 Browser  ───HTTPS──▶  Web App (Node.js, Express, Passenger)      │
 (team)             │   • UI (server-rendered)                   │
                    │   • REST/JSON endpoints for UI             │
 Recipients ─HTTPS──▶   • Public: /o (open), /c (click),         │
 (pixel/links)      │     /u (unsubscribe), /hooks (webhooks)    │
                    │                │                            │
                    │                ▼                            │
                    │        MySQL / MariaDB  ◀──────────┐       │
                    │                ▲                    │       │
                    │                │                    │       │
  cron (1 min) ─────▶  worker.js send      ──SMTP──▶ Mail server (Exim)
  cron (2 min) ─────▶  worker.js inbox     ──IMAP──▶ Mail server (Dovecot)
  cron (15 min)─────▶  worker.js maintain  (warm-up, rollups, OOO resume)
  cron (daily) ─────▶  worker.js health    (DNS, DNSBL, cleanup)
                    └────────────────────────────────────────────┘
```

### 3.2 Technology Stack (all free / open source)

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js 22/24 LTS | From the hosting Node.js selector. |
| Web framework | Express 4/5 | Mature and light. |
| Views | EJS + htmx + Alpine.js | No build step; fast on shared hosting. |
| CSS | Pico.css or a hand-written stylesheet | Vendored, no CDN dependency. |
| Charts | Chart.js (vendored) | For dashboards. |
| Rich-text editor | Quill or TipTap (vendored UMD build) | Email body editing, with an HTML/plain toggle. |
| DB access | Knex + mysql2 | Migrations and a query builder; pure JS. |
| Sessions | express-session + express-mysql-session | Stored in the DB. |
| Passwords | bcryptjs | Pure JS. |
| 2FA | otplib (TOTP) | |
| SMTP | Nodemailer | Pooled connections per mailbox within a tick. |
| IMAP | ImapFlow | Modern, promise-based. |
| MIME parsing | mailparser | Replies, DSNs, OOO messages. |
| CSV | csv-parse | Streaming. |
| XLSX | ExcelJS | |
| Time zones | Luxon | IANA zones. |
| Validation | Zod | Input schemas. |
| Security headers | helmet, csrf protection (csrf-sync), express-rate-limit | |
| HTML sanitizing | sanitize-html | For imported HTML content and inbound message rendering. |
| DNS checks | Node built-in `dns/promises` | SPF, DKIM, DMARC, MX, PTR, DNSBL. |
| Logging | pino (file output) | Rotated by the maintenance worker. |
| Tests | Vitest or `node:test` + supertest | |

### 3.3 Process Model

| Process | Trigger | Responsibility | Time budget |
|---|---|---|---|
| Web | Passenger (on request) | UI, API, tracking endpoints, webhooks. | Per request |
| `worker send` | cron, every 1 min | Advance enrollments, schedule messages, send due messages. | 50 s (configurable) |
| `worker inbox` | cron, every 2–5 min | Fetch new IMAP messages from all mailboxes, classify, apply stop/pause rules. | 100 s |
| `worker maintain` | cron, every 15 min | Warm-up sends and engagement, OOO resume, A/B winner evaluation, stats rollup, log rotation. | 120 s |
| `worker health` | cron, daily | DNS auth checks, blacklist checks, placement test collection, data retention cleanup. | 300 s |

### 3.4 Concurrency and Locking

- **REQ-ARCH-1 (M):** Each worker type acquires a named DB lock (`GET_LOCK('mailer_send', 0)`) at start and exits immediately if the lock is held. This prevents overlapping runs when a tick runs long.
- **REQ-ARCH-2 (M):** A worker stops taking new work once its time budget is spent, finishes the current item and exits cleanly.
- **REQ-ARCH-3 (M):** All timestamps are stored in UTC. Conversion to the lead's or user's time zone happens only for scheduling decisions and display.
- **REQ-ARCH-4 (S):** The same worker commands can run on any always-on machine (a VPS or a local PC) without code changes, in case hosting limits become a bottleneck.

---

## 4. Functional Requirements

### 4.1 Authentication, Users and Roles

| ID | Pri | Requirement |
|---|---|---|
| FR-AUTH-1 | M | Users log in with email and password. Passwords are hashed with bcrypt (cost ≥ 12). |
| FR-AUTH-2 | M | The first-run setup wizard creates the Owner account. Public sign-up does not exist. |
| FR-AUTH-3 | M | Admins can invite, deactivate and change the role of users (Admin, Member, Viewer). |
| FR-AUTH-4 | M | Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`, with an idle timeout of 7 days (configurable). |
| FR-AUTH-5 | M | Login is rate-limited (e.g. 5 failures per 15 min per IP and per account). |
| FR-AUTH-6 | S | Optional TOTP two-factor authentication, which Admins can make mandatory. |
| FR-AUTH-7 | S | Password reset by email, sent through a designated system mailbox. |
| FR-AUTH-8 | M | Authorization is enforced server-side on every route. Members only see resources they own or that are shared with them. |

### 4.2 Sending Accounts (Mailboxes)

| ID | Pri | Requirement |
|---|---|---|
| FR-MBX-1 | M | Add a mailbox with: display name, email address, SMTP host, port and security (SSL/465 or STARTTLS/587), SMTP username and password, IMAP host, port and TLS, and IMAP username and password. The form offers a "same as SMTP" shortcut. |
| FR-MBX-2 | M | A **DirectAdmin preset** fills in `mail.<domain>` with 465/SSL and 993/TLS, so the user only enters the email and password. |
| FR-MBX-3 | M | A **Gmail / Google Workspace preset** uses smtp.gmail.com:465 and imap.gmail.com:993 with an app password. |
| FR-MBX-4 | C | **Microsoft 365 / Outlook** via OAuth2 (XOAUTH2), which needs a free Azure app registration. Microsoft is retiring basic-auth SMTP for M365, so password login is not supported for it. |
| FR-MBX-5 | M | Credentials are encrypted at rest with AES-256-GCM, using a key from an environment variable (`APP_ENC_KEY`). They are never sent back to the browser. |
| FR-MBX-6 | M | **Test connection** checks SMTP AUTH and IMAP login separately and shows a clear pass or fail with the server's error text. |
| FR-MBX-7 | M | Per-mailbox settings: daily send limit (default 30), minimum and maximum gap between sends (default 90–240 s, randomized), signature (HTML and text), reply-to override, and assigned users. |
| FR-MBX-8 | M | Mailbox status values: `active`, `paused` (manual), `warming` (warm-up only, no campaign sends), `error` (auth failure or repeated SMTP errors, auto-paused), `disabled`. |
| FR-MBX-9 | M | After N consecutive SMTP auth or connection failures (default 3), the mailbox is auto-paused and Admins are notified. Its campaign sends are re-routed or held according to the rotation settings (§4.9). |
| FR-MBX-10 | S | Option to save sent campaign emails to the mailbox's IMAP "Sent" folder (IMAP APPEND), so they appear in webmail. Off by default to save mailbox quota. |
| FR-MBX-11 | M | Each mailbox shows sent today versus its limit, its warm-up stage, its health score (§4.20) and its last IMAP sync time. |
| FR-MBX-12 | S | Bulk-add mailboxes from a CSV (email, password, optional hosts) for setups with many DirectAdmin accounts. |
| FR-MBX-13 | M | Per-domain grouping: mailboxes are grouped by sending domain. Domain-level settings include the tracking domain, a domain daily cap and DNS health. |

### 4.3 Lead Import (CSV / XLSX / Google Sheet)

| ID | Pri | Requirement |
|---|---|---|
| FR-IMP-1 | M | Upload a CSV (UTF-8, with or without BOM; comma, semicolon or tab delimited, auto-detected) or an XLSX (first sheet, or a chosen sheet). Max file size 20 MB (configurable). |
| FR-IMP-2 | S | Import from a **Google Sheet** using the sheet's "Publish to web → CSV" URL. This needs no API key or OAuth. A **Re-sync** button and an optional scheduled re-sync add new rows. |
| FR-IMP-3 | M | **Column mapping screen:** each source column is mapped to a standard field (`email`, `first_name`, `last_name`, `company`, `title`, `website`, `phone`, `city`, `country`, `timezone`, `linkedin_url`), to a **custom field**, to a **content field** (§4.3.1) or to "ignore". Headers matching common names are auto-mapped. |
| FR-IMP-4 | M | Custom field names are normalized to `snake_case` and become template variables (e.g. column "Pain Point" → `{{pain_point}}`). |
| FR-IMP-5 | M | Rows without a syntactically valid email are rejected and listed in an import report with the row number and reason. |
| FR-IMP-6 | M | **Deduplication:** emails are normalized (trimmed, lowercased) and deduplicated within the file and against existing leads. The user chooses whether to *update existing leads' fields* or *skip existing leads*. |
| FR-IMP-7 | M | Suppressed addresses and domains (§4.23) are flagged and never enrolled. |
| FR-IMP-8 | M | Option to **skip leads already active in another campaign**, so the same person is not in two sequences at once. |
| FR-IMP-9 | M | The import can target either the lead pool, with a list or tag label, or a campaign directly. |
| FR-IMP-10 | S | Option to run email validation (§4.18) during import, and to auto-exclude invalid or risky results. |
| FR-IMP-11 | M | Imports of 50k rows or more are processed in chunks by the worker rather than within a single web request. Progress is shown in the UI. |
| FR-IMP-12 | M | An import summary shows: total rows, imported, updated, duplicates, invalid, suppressed and skipped (already in campaign). The rejected rows can be downloaded as a CSV. |
| FR-IMP-13 | S | Saved mapping presets, so recurring sheet formats map with one click. |
| FR-IMP-14 | S | Time zone resolution: use the `timezone` column if it is a valid IANA zone. Otherwise derive it from `country` (plus `city` or state where the country has several zones). Otherwise use the campaign default. Each lead's resolved zone and its source are recorded. |

#### 4.3.1 Per-Lead Email Content from the Sheet

The user's sheets can carry pre-written, per-lead content (subject lines, opening lines, or whole bodies). This is a first-class feature.

| ID | Pri | Requirement |
|---|---|---|
| FR-IMP-15 | M | Any column can be mapped as a **content field**. Content fields are treated as *trusted template fragments*. They may contain variables and spintax, which are rendered. In HTML mode they are inserted as sanitized HTML; in plain mode, as plain text. |
| FR-IMP-16 | M | **Step override mapping:** columns can be bound directly to a step, e.g. `step1_subject` → Step 1 subject and `step2_body` → Step 2 body. When a lead has a non-empty override, it replaces the step's template (or variant) for that lead. When it is empty, the step template is used. |
| FR-IMP-17 | M | Ordinary (non-content) fields are inserted as data: HTML-escaped in HTML mode and never parsed for spintax. |
| FR-IMP-18 | M | Before launch, a per-campaign **content check** lists leads whose required variables or overrides are missing (see FR-TPL-6). |

A sample CSV layout is in [Appendix A](#appendix-a-sample-import-csv).

### 4.4 Templates, Variables and Spintax

| ID | Pri | Requirement |
|---|---|---|
| FR-TPL-1 | M | Subjects and bodies support **variables**: `{{first_name}}`, `{{company}}` and any custom or content field `{{field_name}}`. |
| FR-TPL-2 | M | **Fallbacks:** `{{first_name \| "there"}}` uses "there" when the value is empty. |
| FR-TPL-3 | M | **Spintax:** `{Hi|Hello|Hey}`. Nesting is allowed (`{Hi|Hello {there|friend}}`). Braces without a `|` are left as-is, so they don't conflict with CSS or other text. A literal brace is written as `\{`. |
| FR-TPL-4 | M | Spintax choice is **deterministic per lead and step**: the seed is a hash of lead ID, step ID and variant ID, so retries and previews give the same text. |
| FR-TPL-5 | M | **System variables:** `{{sender_name}}`, `{{sender_first_name}}`, `{{sender_email}}`, `{{signature}}`, `{{unsubscribe_link}}`, `{{unsubscribe_url}}`, `{{day_of_week}}` (in the lead's zone), `{{greeting_time}}` (morning/afternoon/evening in the lead's zone). |
| FR-TPL-6 | M | **Missing-variable policy,** set per campaign: (a) *skip lead and flag* (default), or (b) *send with an empty string*. A variable with a fallback is never treated as missing. |
| FR-TPL-7 | S | **Conditional blocks:** `{{#if company}}at {{company}}{{/if}}` and `{{#if x}}…{{else}}…{{/if}}`. |
| FR-TPL-8 | M | **Live preview:** render any step or variant for any specific lead, including subject, HTML, plain text, the chosen spintax and the sender. The preview can re-roll the spintax for preview purposes only. |
| FR-TPL-9 | M | **Test send:** send the rendered email for a chosen lead to any address. It is excluded from stats. |
| FR-TPL-10 | M | **Body format** is set per step: *Plain text* (recommended for cold email; open tracking is impossible) or *HTML* (tracking available). A text alternative is generated automatically for HTML. |
| FR-TPL-11 | S | A reusable **template library**, owned per user and optionally shared. |
| FR-TPL-12 | S | **Spam-word and link checks** in the editor warn about spam-trigger phrases, too many links, image-only bodies, URL shorteners and missing unsubscribe text. |

**Rendering order (normative):**

1. Select the variant (§4.7) and apply any per-lead step override (FR-IMP-16).
2. Substitute **content fields** (raw fragments) into the template.
3. Resolve conditional blocks.
4. Expand **spintax** (seeded, FR-TPL-4).
5. Substitute **data fields** (escaped for HTML) and system variables, applying fallbacks.
6. Append the signature and the compliance footer, if configured.
7. Rewrite links for click tracking (HTML, or plain text if enabled; §4.16).
8. Inject the open-tracking pixel (HTML only, if enabled).
9. Generate the plain-text alternative (HTML mode) and add headers (§4.10).

### 4.5 Campaigns and Multi-Step Sequences

| ID | Pri | Requirement |
|---|---|---|
| FR-SEQ-1 | M | Create, edit, duplicate, archive and delete campaigns. Deletion requires confirmation and keeps aggregated stats unless the user chooses "delete everything". |
| FR-SEQ-2 | M | A sequence is made of **nodes**: **Email** (with 1+ variants), **Wait** (delay), **Condition** (branch, §4.6), **Action** (set lead status, add or remove a tag, move to another campaign, notify user) and **End**. |
| FR-SEQ-3 | M | The simple mode is a linear list: *Email 1 → wait N days → Email 2 → …*. Each Email after the first shows "send N days after previous step if no reply". |
| FR-SEQ-4 | M | Wait durations are set in minutes, hours or days, with a **business days only** option (skips Saturday and Sunday in the lead's zone; the weekend days are configurable). |
| FR-SEQ-5 | M | **Threading,** set per Email step: *New thread* (own subject) or *Reply in same thread* (subject `Re: <previous subject>`, with `In-Reply-To` and `References` set to the previous message's Message-ID). The default for follow-ups is same thread. |
| FR-SEQ-6 | M | Campaign states: `draft`, `scheduled` (starts at a datetime), `active`, `paused`, `completed` (all leads finished), `archived`. |
| FR-SEQ-7 | M | Leads can be **added to an active campaign** at any time. New leads start at the first node. |
| FR-SEQ-8 | M | Editing an active sequence: text edits apply to messages not yet rendered. Structural edits (adding or removing nodes) are allowed. Leads waiting on a removed node are moved to the next valid node, after a confirmation dialog that shows how many leads are affected. |
| FR-SEQ-9 | M | Per-lead controls within a campaign: pause, resume, stop, restart from step N, mark as meeting booked, mark as interested or not interested, and remove from campaign. |
| FR-SEQ-10 | M | **Enrollment status** values: `pending`, `active`, `waiting` (on Wait/Condition), `paused_manual`, `paused_ooo`, `completed`, `replied`, `bounced`, `unsubscribed`, `meeting_booked`, `stopped`, `error`. |
| FR-SEQ-11 | M | **Launch checklist** before activation: at least one active mailbox, all steps have content, no missing variables (or acknowledged), unsubscribe present (if required by settings), sending window defined, and DNS health shows no critical errors. Errors block launch; warnings can be acknowledged. |
| FR-SEQ-12 | S | A per-campaign **daily new-lead cap**, separate from the mailbox caps, e.g. "start at most 40 new leads per day; follow-ups always have priority". |
| FR-SEQ-13 | M | **Follow-up priority:** when capacity is limited, due follow-ups are sent before first emails to new leads. |
| FR-SEQ-14 | S | Campaign-level **CC/BCC** (e.g. BCC to a CRM drop-box address). |

### 4.6 Branching

| ID | Pri | Requirement |
|---|---|---|
| FR-BR-1 | M | A **Condition** node has a *Yes* branch and a *No* branch. Supported conditions: **Opened** a given email step (any variant), **Clicked** (any link, or a specific link) in a given step, **Replied** (used with "continue on reply", FR-STOP-2), **Lead field** equals or contains a value, and **Has tag**. |
| FR-BR-2 | M | **Evaluation window:** "Wait up to N hours/days for the event." Mode (a) *branch immediately when the event occurs*, or mode (b) *evaluate at the end of the window*. If the event hasn't happened by the end of the window, the lead takes *No*. |
| FR-BR-3 | M | Field and tag conditions are evaluated instantly (no window). |
| FR-BR-4 | M | Opens and clicks flagged as **probable bot/proxy** (§4.16) do **not** satisfy branch conditions by default. A per-condition toggle can count them. |
| FR-BR-5 | M | Branches can rejoin (both lead to the same later node) or end separately. The graph must be acyclic. The editor rejects loops. |
| FR-BR-6 | M | The UI shows the flow as a vertical tree with split branches. It shows the number of leads currently at each node and the count that took each branch. |
| FR-BR-7 | S | A Condition can test the **reply category** (e.g. *Interested* → Action "notify owner + stop"; *Not now* → Action "move to nurture campaign"). This requires "continue on reply" for that campaign. |
| FR-BR-8 | M | The UI warns that **open-based branching is unreliable**: Apple Mail Privacy Protection inflates opens, and plain-text emails can't be tracked. Click- and reply-based branching is recommended. |

### 4.7 A/B Testing

| ID | Pri | Requirement |
|---|---|---|
| FR-AB-1 | M | Each Email step can have **up to 5 variants** (A–E), each with its own subject and/or body. A blank subject in a "same thread" step inherits the thread subject. |
| FR-AB-2 | M | Leads are assigned to a variant at render time by **weighted random** assignment (default: equal weights). The assignment is stored and never changes for that lead. |
| FR-AB-3 | M | Per-variant stats: sent, delivered, unique opens, unique clicks, replies, positive replies (category *Interested*/*Meeting*), bounces, unsubscribes, and rates for each. |
| FR-AB-4 | M | Variants can be paused or resumed, or have their weight changed, at any time. Paused variants receive no new leads. |
| FR-AB-5 | S | **Auto-winner (optional):** after each variant reaches the minimum sample (default 100 delivered), the variant with the best chosen metric (reply rate by default, or positive-reply rate, or click rate) is promoted to 100% weight. This happens only when its lead over the runner-up passes a two-proportion z-test at a configurable confidence (default 90%). Otherwise the test continues until the max sample, then the leader wins. The decision is logged. |
| FR-AB-6 | M | Reports clearly mark the variant that is currently winning and whether the difference is statistically meaningful. |

### 4.8 Scheduling, Time Zones, Limits and Throttling

| ID | Pri | Requirement |
|---|---|---|
| FR-SCH-1 | M | **Sending window per campaign:** allowed weekdays and start/end time (e.g. Mon–Fri 08:30–17:00). A schedule can have several windows per day (e.g. 08:30–11:30 and 13:30–16:30). |
| FR-SCH-2 | M | **Time zone mode,** per campaign: (a) *Lead's time zone* (default), using the resolved lead zone, falling back to the campaign default; or (b) *Fixed time zone*. |
| FR-SCH-3 | M | When a message becomes due outside the window, it is scheduled for the **next window opening** in the applicable zone, plus a random offset (0–N minutes, default 0–45) to avoid bursts at window start. |
| FR-SCH-4 | M | **Daily limits:** per mailbox (FR-MBX-7), per domain (FR-MBX-13), per campaign for new leads (FR-SEQ-12), and a **global hourly and daily cap** matching the hosting provider's limit (CON-4). Every limit is enforced. The strictest one wins. |
| FR-SCH-5 | M | **Throttling:** each mailbox waits a randomized gap (min–max seconds) between sends, so sending never happens in bursts. |
| FR-SCH-6 | S | **Recipient-domain throttling:** at most N emails per day to the same recipient domain (default 10), across all mailboxes. This avoids looking like a campaign against one company. |
| FR-SCH-7 | S | **Ramp-up for new campaigns:** start at X new leads per day and increase by Y per day up to the cap. |
| FR-SCH-8 | M | Daily counters reset at midnight in the **mailbox's** time zone (configurable; defaults to the server/account zone). |
| FR-SCH-9 | S | **Holiday/blackout dates** per campaign, with no sends on listed dates. |
| FR-SCH-10 | M | A campaign **start datetime** and an optional **end datetime**, after which no new leads start. |
| FR-SCH-11 | M | The UI shows a **forecast**: expected sends per day for the next 7 days, based on leads, steps and limits. |

### 4.9 Mailbox Rotation

| ID | Pri | Requirement |
|---|---|---|
| FR-ROT-1 | M | A campaign can use **one or many mailboxes**. |
| FR-ROT-2 | M | When a lead enrolls (at its first send), it gets **one sending mailbox** that is **sticky** for the whole sequence. All follow-ups come from the same sender and thread. |
| FR-ROT-3 | M | **Assignment strategy:** pick the eligible mailbox with the most remaining capacity today. Ties are broken round-robin. A mailbox is eligible if it is active, not in error, under its caps and not excluded by health rules. |
| FR-ROT-4 | M | If a lead's sticky mailbox becomes unavailable (paused, error or removed from the campaign), the system either (a) *holds* the lead's follow-ups until the mailbox is back (default), or (b) *reassigns* to another mailbox and sends the follow-up as a new thread. This is a campaign setting. |
| FR-ROT-5 | S | Optional per-mailbox **weight** to skew distribution. |
| FR-ROT-6 | S | **Auto-exclusion:** a mailbox whose bounce rate is above 5% over its last 100 sends, or that appears on a major blacklist, is automatically removed from rotation and an Admin is alerted. |

### 4.10 Sending Engine

| ID | Pri | Requirement |
|---|---|---|
| FR-SND-1 | M | Every send tick does: (1) **advance enrollments** whose `next_run_at ≤ now`, running instant nodes (Condition on field, Action) and creating an `outbound_messages` row for Email nodes with a computed `scheduled_at` (§4.8); then (2) **dispatch**: for each eligible mailbox whose gap has elapsed, send the oldest due message, giving follow-ups priority. Repeat until the budget is spent or no work is left. |
| FR-SND-2 | M | **Idempotency:** a message moves `queued → sending → sent` (or `failed`). Before the SMTP call the row is set to `sending` with `claimed_at`. If the worker dies, rows stuck in `sending` for more than 10 min are marked `uncertain` and **not automatically resent**. They are shown for manual review. A duplicate email is worse than a missed one. |
| FR-SND-3 | M | Rendering happens **at send time** (not at enrollment), so template edits and refreshed lead data apply. The final rendered subject, body and headers are stored with the message. |
| FR-SND-4 | M | **Headers:** `Message-ID: <{random}.{msgRef}@{sending-domain}>`, `Date`, `From: "Name" <email>`, optional `Reply-To`, `In-Reply-To`/`References` for threaded steps, `List-Unsubscribe: <mailto:…>, <https://…/u/{token}>`, and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (when enabled). There are no identifying `X-Mailer` or campaign headers. |
| FR-SND-5 | M | **SMTP result handling:** `2xx` → `sent`. `5xx` at RCPT/DATA → **hard bounce** (lead bounced, stop rules apply). `4xx` → **retry** with backoff (15 min, 1 h, 4 h; max 3), then `failed` as a soft bounce. Connection or auth errors count against the mailbox (FR-MBX-9), and the message is put back in the queue without counting as an attempt. |
| FR-SND-6 | M | Nodemailer connections are reused per mailbox within a tick and closed at the end of the tick. |
| FR-SND-7 | M | Before every send, the engine **re-checks**: lead not suppressed or unsubscribed, enrollment still active, no reply received since scheduling (the inbox may have synced in between), and all caps still respected. |
| FR-SND-8 | M | Optionally, a copy is appended to the IMAP Sent folder (FR-MBX-10). |
| FR-SND-9 | M | **Emergency stop:** a global "Pause all sending" switch, checked at the start of every dispatch iteration. |

### 4.11 Inbound Processing: Replies, Bounces, Auto-Replies

| ID | Pri | Requirement |
|---|---|---|
| FR-IN-1 | M | The inbox worker connects to each active mailbox over IMAP and fetches messages in **INBOX** (and optionally the **Junk/Spam** folder) with UID greater than the last processed UID. It tracks `UIDVALIDITY` and resyncs safely when that changes. |
| FR-IN-2 | M | The first sync fetches only the last N days (default 14), to avoid importing the whole mailbox history. |
| FR-IN-3 | M | Each message is classified in this order: **(1) Bounce/DSN → (2) Auto-reply/OOO → (3) Reply to a campaign message → (4) Other** (unrelated mail, which is ignored, or stored as "unmatched" if the sender is a known lead). |
| FR-IN-4 | M | **Matching to a campaign message:** (a) `In-Reply-To`/`References` contains a Message-ID we generated; otherwise (b) the sender address equals a lead with a message from this mailbox in the last 60 days, and the subject matches after removing `Re:`/`Fwd:`/`AW:`/`SV:` and similar prefixes; otherwise (c) the sender matches a lead email at all, which is low confidence and flagged for review. |
| FR-IN-5 | M | **Bounce detection:** `Content-Type: multipart/report; report-type=delivery-status`, or a sender like `MAILER-DAEMON@`/`postmaster@` with a DSN-like body. Extract the `Final-Recipient`, the `Status` code, the `Diagnostic-Code` and the original Message-ID (from the attached headers). `5.x.x` → hard bounce. `4.x.x` → soft. Unparseable DSNs are classified heuristically (Appendix C) and flagged. |
| FR-IN-6 | M | **Auto-reply detection** (RFC 3834 and heuristics): headers `Auto-Submitted: auto-replied` or `auto-generated`, `X-Autoreply`, `X-Autorespond`, `X-Auto-Response-Suppress`, `Precedence: auto_reply`/`bulk`/`junk`, plus subject and body patterns in multiple languages (Appendix C). |
| FR-IN-7 | M | Inbound messages are stored with headers, text, sanitized HTML and attachment metadata (attachments up to 5 MB stored, larger ones just referenced). They are linked to the lead, enrollment, outbound message and thread. |
| FR-IN-8 | M | Processing is idempotent. A message is identified by (mailbox, UIDVALIDITY, UID) and by its Message-ID, so reprocessing never creates duplicates. |
| FR-IN-9 | S | Mark processed replies as read in IMAP (optional; off by default so the user's webmail is unchanged). |
| FR-IN-10 | M | Replies from a **different address at the same company domain** (e.g. a colleague the lead forwarded to) are matched by the `References` header and attributed to the original lead's thread. |

### 4.12 Automatic Stop Rules

| ID | Pri | Requirement |
|---|---|---|
| FR-STOP-1 | M | **Stop on reply (default):** a genuine (non-auto) reply stops the sequence for that lead. Status → `replied`. |
| FR-STOP-2 | S | Per campaign, "continue on reply" can be enabled for specific flows, used with reply-category branching (FR-BR-7). |
| FR-STOP-3 | M | **Stop on hard bounce:** status → `bounced`. The address is added to the suppression list with the reason `hard_bounce`. |
| FR-STOP-4 | M | **Stop on unsubscribe:** status → `unsubscribed`. Suppressed globally (§4.23). |
| FR-STOP-5 | M | **Stop on meeting booked,** triggered by (a) a manual "Meeting booked" action, (b) a reply categorized *Meeting booked* and confirmed by the user, or (c) an **inbound booking webhook** (FR-STOP-8). Status → `meeting_booked`. |
| FR-STOP-6 | S | **Stop for the whole company on reply** (optional): a reply from anyone at `@company.com` stops all active enrollments with the same recipient domain in the same campaign. Free-mail domains (gmail.com, outlook.com, etc.) are excluded. |
| FR-STOP-7 | M | **Soft bounce threshold:** after N soft-bounced sends to a lead (default 3), stop and flag. |
| FR-STOP-8 | S | **Meeting webhook endpoint** `POST /hooks/meeting/{secret}` accepts JSON payloads from Cal.com (free plan supports webhooks), Calendly (webhooks need a paid Calendly plan), Zapier/Make or a generic `{ "email": "..." }`. It matches on attendee email and stops all their active enrollments. |
| FR-STOP-9 | M | Every stop records a reason, a timestamp and the triggering message or event, visible in the lead timeline. |

### 4.13 Out-of-Office Detection, Pause and Resume

| ID | Pri | Requirement |
|---|---|---|
| FR-OOO-1 | M | An auto-reply matched to a lead **does not** count as a reply and does not stop the sequence by default. |
| FR-OOO-2 | M | **Return-date extraction:** the body is parsed for a return date ("back on 15 January", "until 12/03", "returning Monday", ISO dates; English first, with other languages per Appendix C). The date is interpreted in the lead's zone, with an ambiguous `dd/mm` vs `mm/dd` resolved by the lead's country. |
| FR-OOO-3 | M | **Campaign setting "On out-of-office":** (a) *Pause until return date + 1 business day, then resume* (default; if no date is found, pause for N days, default 7); (b) *Ignore and continue*; (c) *Stop*. |
| FR-OOO-4 | M | Paused-by-OOO leads have status `paused_ooo` with `resume_at`. The maintenance worker resumes them at `resume_at`, recalculating the next send in the sending window. |
| FR-OOO-5 | M | Users can override per lead: resume now, change the resume date or stop. |
| FR-OOO-6 | S | If the OOO message names an alternative contact (an email address in the body), it is shown in the inbox with a one-click action "Add as new lead to this campaign". |
| FR-OOO-7 | M | Other auto-replies, such as "ticket received" or "this address is no longer monitored", are classified separately: `auto_reply_other` and `left_company`. For `left_company` the default action is stop. |

### 4.14 Reply Categorization

| ID | Pri | Requirement |
|---|---|---|
| FR-CAT-1 | M | Every inbound reply gets one category: **Interested**, **Meeting booked/requested**, **Not interested**, **Not now / later**, **Wrong person / referral**, **Unsubscribe request**, **Out of office**, **Auto-reply (other)**, **Left company**, **Bounce**, **Uncategorized**. |
| FR-CAT-2 | M | The **default classifier is rule-based and free:** header checks for auto-replies and DSNs, then weighted keyword and phrase rules on the *new* text only (quoted history and signatures are stripped), with negation handling (e.g. "not interested" must not match *Interested*). The rule lists are in Appendix C and editable in Settings. |
| FR-CAT-3 | M | Each automatic category has a confidence score. Below the threshold (configurable), the category is **Uncategorized** and shown in a "Needs review" view. |
| FR-CAT-4 | M | Users can change the category with one click. The change is recorded, and the lead's status is updated if needed (e.g. *Unsubscribe request* → suppress). |
| FR-CAT-5 | M | An **Unsubscribe request** reply ("remove me", "unsubscribe", "stop emailing") automatically suppresses the address. |
| FR-CAT-6 | S | **Custom categories** (name and color) and **custom rules** (e.g. "contains 'pricing'" → Interested). |
| FR-CAT-7 | C | An **optional AI classifier** using the user's own LLM API key (or a locally hosted model). It is off by default and is the only possible non-free component. When enabled, it runs only on messages the rules couldn't classify confidently. |
| FR-CAT-8 | S | A user-confirmed category of Interested or Meeting can trigger a notification (§4.25) and an optional outbound webhook. |

### 4.15 Unified Inbox

| ID | Pri | Requirement |
|---|---|---|
| FR-UBX-1 | M | A single inbox shows **threads** (all inbound replies with their outbound history) across all mailboxes the user can access. |
| FR-UBX-2 | M | Filters: mailbox, campaign, category, status (unread, read, needs review, archived), assigned user and date range. Plus full-text search on sender, subject and body. |
| FR-UBX-3 | M | The thread view shows the full conversation in order: our outbound steps, the lead's replies and auto-replies. A lead side panel shows fields, campaign status, category, tags and an activity timeline. |
| FR-UBX-4 | M | **Reply from the inbox:** the reply is sent through the **same mailbox** that sent to the lead, with correct `In-Reply-To`/`References`, optional quoting, and saved templates/snippets with variables. It is appended to the IMAP Sent folder by default. |
| FR-UBX-5 | M | Thread actions: change category, mark read/unread, archive, assign to a user, pause/resume/stop the lead, mark meeting booked, add a note (internal only) and add tags. |
| FR-UBX-6 | S | **Forward** a thread to any address. |
| FR-UBX-7 | M | Unread counts per category and mailbox. New replies appear without a full page reload (htmx polling every 60 s). |
| FR-UBX-8 | M | HTML from inbound emails is **sanitized** and shown in a sandboxed iframe with remote images blocked by default (a "load images" button is available). |
| FR-UBX-9 | S | Keyboard shortcuts: j/k to navigate, e to archive, r to reply, 1–9 to set a category. |
| FR-UBX-10 | S | Manual (non-campaign) replies a user sends from webmail are picked up from the IMAP Sent folder, if enabled, so the thread history stays complete. |

### 4.16 Open, Click and Reply Tracking

| ID | Pri | Requirement |
|---|---|---|
| FR-TRK-1 | M | **Open tracking** (HTML only, per campaign or step toggle): a 1×1 transparent GIF at `https://{tracking-host}/o/{token}.gif`. The token is an HMAC-signed message reference, so it can't be enumerated or forged. |
| FR-TRK-2 | M | **Click tracking** (per campaign or step toggle): links are rewritten to `https://{tracking-host}/c/{token}`. The token encodes the message reference and link index. The original URL is stored server-side, not in the URL. The endpoint answers with a 302 redirect to the original. `mailto:`, `tel:` and the unsubscribe link are never rewritten. |
| FR-TRK-3 | M | Every event records: message, lead, step, variant, mailbox, timestamp, IP (stored truncated or hashed; see §9), user-agent and **classification**: `human`, `probable_bot`, or `proxy` (Apple MPP, Google Image Proxy). |
| FR-TRK-4 | M | **Bot heuristics:** a click less than 10 s after delivery, an open or click from known security-scanner user-agents and IP ranges, many links in one email "clicked" within 2 s, or a HEAD request → `probable_bot`. Apple MPP opens (Apple proxy user-agent or IP ranges) → `proxy`. Rules are configurable. |
| FR-TRK-5 | M | Metrics count **unique** opens and clicks per message (first human event), with total counts available. Reports exclude `probable_bot` by default. `proxy` opens are shown separately. |
| FR-TRK-6 | M | **Reply tracking** comes from inbound processing (§4.11) and does not depend on HTML or pixels. This is the most reliable metric and the default for A/B winner selection. |
| FR-TRK-7 | M | The tracking endpoints are fast (< 100 ms p95, write the event and return) and **never fail visibly**: even on errors the pixel returns a GIF and clicks redirect. An unknown token redirects to the configured homepage. |
| FR-TRK-8 | S | Optional **plain-text click tracking** (rewriting visible URLs). Off by default, because long tracking URLs in plain text hurt credibility. |

### 4.17 Custom Tracking Domain

| ID | Pri | Requirement |
|---|---|---|
| FR-TD-1 | M | Each sending domain can have its own tracking host (e.g. `track.sendingdomain.com`), so tracked links align with the sender domain. Shared generic tracking domains hurt deliverability. |
| FR-TD-2 | M | The app identifies the tracking host from the `Host` header and only serves tracking routes (`/o`, `/c`, `/u`) on tracking hosts. The UI is not served there. |
| FR-TD-3 | M | **Verification:** the UI checks that the tracking host resolves, serves HTTPS with a valid certificate, and returns a per-install verification token at `/.well-known/mailer-verify`. Only verified hosts can be used. |
| FR-TD-4 | M | If no custom tracking host is configured, the app's own host is used, with a warning in the launch checklist. |
| FR-TD-5 | M | A tracking host's root URL redirects to a configurable page (e.g. the company website). |

### 4.18 Email Validation

| ID | Pri | Requirement |
|---|---|---|
| FR-VAL-1 | M | **Free, local validation pipeline:** (1) syntax (RFC 5322-practical); (2) **MX lookup**, falling back to an A record; no mail host → invalid; (3) **disposable domain** list (bundled open-source list, updatable); (4) **role-based** local part (`info@`, `admin@`, `support@`, `sales@`…) → risky; (5) **typo suggestion** for common domains (`gmial.com` → `gmail.com`). |
| FR-VAL-2 | S | **SMTP mailbox probe (optional, off by default):** connect to the recipient MX, send `RCPT TO` and do not send DATA. It also detects **catch-all** domains by probing a random address. It is off by default because outbound port 25 is often blocked on shared hosting, and probing can harm the server IP's reputation. If enabled, it is rate-limited per domain. |
| FR-VAL-3 | M | Results: `valid`, `risky` (role, catch-all, unknown), `invalid` and `unknown`. Each has a reason, and the result is cached per address for 30 days (configurable). |
| FR-VAL-4 | M | Campaign setting: send to *valid only*, *valid + risky* (default) or *all except invalid*. |
| FR-VAL-5 | M | Validation can run on import, on demand for a list, or automatically before a lead's first send. |
| FR-VAL-6 | C | A pluggable adapter for external validation APIs (e.g. a free-tier service), off by default. |

### 4.19 Email Warm-Up

> **Note on scope:** Commercial warm-up (as in Reply.io) relies on a network of thousands of real mailboxes that open, reply to and rescue each other's emails from spam. A free, self-hosted system cannot reproduce that network. Mailer offers the parts that *can* be done for free: gradual **volume ramp-up**, **peer warm-up between the user's own mailboxes** (most useful across *different* domains and providers), and **seed-account engagement**. Mailboxes on the same server share an IP, so peer warm-up between them mostly builds domain and mailbox history rather than IP reputation.

| ID | Pri | Requirement |
|---|---|---|
| FR-WU-1 | M | **Ramp-up schedule** per mailbox: start at X campaign emails per day (default 5) and increase by Y per day (default 2–3) up to the mailbox's daily limit. Campaign capacity follows the ramp automatically. |
| FR-WU-2 | S | **Peer warm-up:** mailboxes in "warm-up pool" mode exchange natural-looking emails, generated from a bundled library of neutral business-conversation templates with spintax. The worker then logs into the recipient mailbox over IMAP, **opens** the message, **moves it from Spam/Junk to Inbox** if needed, flags some as important and **replies** to a share of them (default 30–40%). |
| FR-WU-3 | S | **Seed accounts:** the user can register their own Gmail, Yahoo and other accounts (IMAP with app passwords) as warm-up recipients. Engagement is handled the same way as FR-WU-2. |
| FR-WU-4 | S | Warm-up emails carry a hidden marker (a token in a custom header, plus a token in the body) so the warm-up worker can find and auto-archive them. They are excluded from the unified inbox and from all campaign stats. |
| FR-WU-5 | S | Warm-up volume per mailbox is configurable (default starts at 2 per day and grows to 15–20 per day) and counts toward the provider/global caps but **not** toward campaign daily limits. |
| FR-WU-6 | S | A **warm-up dashboard** per mailbox shows: emails sent and received, % landed in inbox vs spam (from IMAP folder checks), and current ramp day. |
| FR-WU-7 | M | New mailboxes default to `warming` status for a configurable number of days (default 14) before campaigns can use them. An Admin can override this. |

### 4.20 Deliverability Health Checks

| ID | Pri | Requirement |
|---|---|---|
| FR-HC-1 | M | **Per-domain DNS checks** (daily and on demand): **SPF** exists, is valid and authorizes the sending server's IP (with the include chain evaluated within the 10-lookup limit); **DKIM** record exists for the configured selector (DirectAdmin's default selector is `x`, i.e. `x._domainkey.<domain>`) and its key parses; **DMARC** exists, with the policy shown (`none`/`quarantine`/`reject`) and a recommendation; **MX** exists; **PTR/rDNS** of the sending IP exists and forward-confirms; and the tracking host has a valid TLS certificate. |
| FR-HC-2 | M | **Live auth test:** send a test email from a mailbox to a seed or internal mailbox, then read the `Authentication-Results` header over IMAP to confirm `spf=pass`, `dkim=pass` and `dmarc=pass` as actually evaluated by the receiver. |
| FR-HC-3 | M | Each mailbox and domain gets a **health score (0–100)** from: DNS results, blacklist status, 7-day bounce rate, spam-complaint signals (unsubscribe rate), warm-up inbox rate and placement results. The score has a traffic-light display, and the UI explains the factors and how to fix them. |
| FR-HC-4 | M | **Health guard rules:** a 7-day bounce rate above 3% gives a warning; above 5% the mailbox is auto-paused. A blacklisting on a major list gives a warning and removal from rotation (FR-ROT-6). A DKIM or SPF failure blocks campaign launch. |
| FR-HC-5 | S | The UI shows copy-paste DNS records for SPF, DMARC and tracking CNAME/A, with domain-specific values filled in. |

### 4.21 Blacklist Monitoring

| ID | Pri | Requirement |
|---|---|---|
| FR-BL-1 | M | **Daily DNSBL checks** of: each sending server **IP** (discovered from the SMTP host, or a `Received` header in the test email) against IP lists; each **sending domain and tracking domain** against domain lists (URIBL/DBL-type). |
| FR-BL-2 | M | **Default list set** (configurable), including: Spamhaus ZEN (IP) and DBL (domain), Barracuda, SpamCop, Mailspike, PSBL, UCEPROTECT L1, SURBL and URIBL. The UI notes that Spamhaus blocks queries from big public resolvers and has free-use limits, so queries must use the server's own resolver, and Spamhaus may need a free DQS key. |
| FR-BL-3 | M | Results are stored with a history. A new listing triggers an alert (§4.25) with the delisting link for that list. |
| FR-BL-4 | M | A shared-hosting IP listing is shown with guidance: on shared hosting the IP is shared with other customers, and delisting usually goes through the hosting provider. |

### 4.22 Inbox Placement Tests

| ID | Pri | Requirement |
|---|---|---|
| FR-IPT-1 | S | The user registers **seed mailboxes** they own at major providers (Gmail and Yahoo via IMAP with app passwords; Outlook.com/Hotmail needs OAuth2, since Microsoft disabled basic-auth IMAP for consumer accounts). |
| FR-IPT-2 | S | **Run a test:** choose a mailbox and a campaign step (rendered for a sample lead). The system sends it to every seed account with a unique token. After a wait (default 10 min, polling up to 60 min), it checks each seed over IMAP for which folder the email landed in: Inbox, Promotions/Updates label (Gmail via `X-GM-LABELS`), Spam, or not received. |
| FR-IPT-3 | S | The report shows inbox/spam/missing per provider and authentication results from the headers, and keeps a history per mailbox. |
| FR-IPT-4 | C | Scheduled weekly placement tests per active mailbox. |

### 4.23 Unsubscribe and Suppression

| ID | Pri | Requirement |
|---|---|---|
| FR-UNS-1 | M | A **global suppression list** of exact addresses and whole domains (e.g. `competitor.com`), with a reason (`unsubscribed`, `hard_bounce`, `complaint`, `manual`, `reply_request`) and a date. |
| FR-UNS-2 | M | The `{{unsubscribe_link}}` variable renders a link to `https://{tracking-host}/u/{token}`. GET shows a simple confirmation page ("You've been unsubscribed", with optional reason buttons). The suppression applies **immediately on GET** for user convenience. |
| FR-UNS-3 | M | The `List-Unsubscribe` and `List-Unsubscribe-Post` headers (RFC 8058) are on by default. A POST to `/u/{token}` suppresses without any page. |
| FR-UNS-4 | M | A campaign setting **requires an unsubscribe link or opt-out text** in the first email (default on). The launch checklist warns if it is missing. Plain-text opt-out wording such as "Reply 'no' and I won't follow up" is accepted when the user acknowledges it. |
| FR-UNS-5 | M | Suppression is checked at import, enrollment and **immediately before every send**. |
| FR-UNS-6 | M | Import and export suppression lists as CSV. |
| FR-UNS-7 | M | A suppressed lead's data is kept only to the minimum needed to keep suppressing them (email hash or address plus reason). See §9 on erasure. |

### 4.24 Reports and Dashboards

| ID | Pri | Requirement |
|---|---|---|
| FR-RPT-1 | M | **Home dashboard:** today's and the 7- or 30-day sent, delivered, replies, positive replies, bounce rate and unsubscribes; campaigns needing attention; mailbox health; and inbox counts by category. |
| FR-RPT-2 | M | **Campaign report:** funnel (enrolled → contacted → opened → clicked → replied → interested → meeting), per-step and per-variant tables, lead status breakdown, and a daily timeline chart. |
| FR-RPT-3 | M | **Step and variant report:** the metrics in FR-AB-3, with winner indication (FR-AB-6). |
| FR-RPT-4 | M | **Mailbox report:** sends, bounces, replies, health score trend and warm-up stats per mailbox. Because Mailer is email-only, the mailbox and domain serve as the "channel" dimension. |
| FR-RPT-5 | M | **Team member report:** per user, the campaigns they own, emails sent, replies, positive replies, meetings booked, and **reply handling time** (median time from inbound reply to first response from the inbox). |
| FR-RPT-6 | M | Every report has filters (date range, campaign, mailbox, user, variant) and **CSV export**. |
| FR-RPT-7 | M | Metric definitions are fixed and shown as tooltips (§4.24.1). |
| FR-RPT-8 | M | Reports read from **daily rollup tables**, refreshed by the maintenance worker, for speed on shared hosting. "Today" figures are computed live. |
| FR-RPT-9 | S | **Lead activity export** for a campaign: every lead with status, category, last event and step reached. |

#### 4.24.1 Metric Definitions

| Metric | Definition |
|---|---|
| Sent | Messages accepted by our SMTP server (`status = sent`). |
| Delivered | Sent − hard bounces − soft bounces that finally failed. |
| Bounce rate | (Hard + final soft bounces) ÷ Sent. |
| Open rate | Unique messages with ≥ 1 *human* open ÷ Delivered (HTML-tracked messages only). Proxy opens are shown as a separate figure. |
| Click rate | Unique messages with ≥ 1 *human* click ÷ Delivered (click-tracked messages only). |
| Reply rate | Leads with ≥ 1 genuine reply (excluding OOO, auto, bounce) ÷ Leads contacted. |
| Positive reply rate | Leads whose reply is categorized Interested or Meeting ÷ Leads contacted. |
| Unsubscribe rate | Unsubscribes ÷ Delivered. |
| Meetings | Leads with status `meeting_booked`. |

### 4.25 Notifications

| ID | Pri | Requirement |
|---|---|---|
| FR-NTF-1 | M | In-app notifications: new interested or meeting reply, mailbox error or auto-pause, blacklist listing, campaign completed, and an import finished or failed. |
| FR-NTF-2 | S | Email notifications for the same events, through a designated system mailbox, with per-user preferences and an optional daily digest. |
| FR-NTF-3 | C | **Outbound webhooks** (to Zapier, Make or a custom URL) for events: `reply.received`, `reply.categorized`, `lead.status_changed`, `meeting.booked`. Payloads are signed with HMAC. This is a free integration path to CRMs. |

### 4.26 Settings, Audit Log, Backup and Export

| ID | Pri | Requirement |
|---|---|---|
| FR-SET-1 | M | **Global settings:** company name and postal address (for the footer), default time zone, global send caps (hourly and daily), the pause-all switch, default campaign settings, the tracking token secret (auto-generated), data retention periods, and the category rule lists. |
| FR-SET-2 | M | An **audit log** records logins, user changes, mailbox credential changes, campaign launches, pauses and deletions, suppression changes and exports, with user, IP and timestamp. |
| FR-SET-3 | M | **Backups:** a documented cron job runs `mysqldump` nightly to a gzip file in the home directory (not web-accessible) and keeps the last 14. DirectAdmin's own backups are also recommended. |
| FR-SET-4 | M | **Data export:** leads, campaigns, events and suppressions as CSV. |
| FR-SET-5 | M | A **system status page** shows the last run time and duration of each worker, queue depth, errors in the last 24 h, DB size and the configured cron commands. Admins are warned if a worker hasn't run in more than 3× its interval. |

---

## 5. Data Model

The main tables are listed below. All tables have `id BIGINT UNSIGNED AUTO_INCREMENT PK`, plus `created_at` and `updated_at` (UTC) unless noted. Engine InnoDB, charset `utf8mb4`.

| Table | Key columns | Notes |
|---|---|---|
| `users` | email (unique), name, password_hash, role, totp_secret_enc, is_active, last_login_at | |
| `sessions` | session_id, expires, data | Created by express-mysql-session. |
| `domains` | name (unique), tracking_host, tracking_verified_at, daily_cap, dkim_selector, last_dns_check_json, health_score | |
| `mailboxes` | domain_id, email (unique), display_name, smtp_host/port/secure, smtp_user, smtp_pass_enc, imap_host/port/secure, imap_user, imap_pass_enc, status, daily_limit, min_gap_s, max_gap_s, weight, warmup_enabled, warmup_started_at, ramp_day, signature_html, signature_text, save_to_sent, last_sent_at, consecutive_failures, imap_uidvalidity, imap_last_uid, imap_last_sync_at, health_score, timezone | |
| `mailbox_users` | mailbox_id, user_id | Assigns mailboxes to members. |
| `leads` | email (unique, normalized), first_name, last_name, company, title, website, country, city, timezone, timezone_source, custom_fields JSON, content_fields JSON, validation_status, validation_reason, validated_at, owner_user_id | |
| `lead_tags` | lead_id, tag | |
| `imports` | user_id, source_type (csv/xlsx/gsheet), source_name/url, mapping JSON, status, totals JSON, error_report_path | |
| `campaigns` | owner_user_id, name, status, settings JSON (time zone mode, windows, missing-var policy, OOO action, stop rules, tracking toggles, validation policy, ramp, caps), start_at, end_at | |
| `campaign_mailboxes` | campaign_id, mailbox_id | |
| `sequence_nodes` | campaign_id, type (email/wait/condition/action/end), config JSON, next_node_id, yes_node_id, no_node_id, position | A DAG. |
| `step_variants` | node_id, label (A–E), subject, body, body_format, weight, is_active, is_winner | |
| `campaign_leads` (enrollment) | campaign_id, lead_id, mailbox_id (sticky), status, current_node_id, next_run_at, resume_at, stop_reason, thread_root_message_id, variant_assignments JSON, enrolled_at, completed_at | UNIQUE(campaign_id, lead_id). INDEX(status, next_run_at). |
| `outbound_messages` | campaign_lead_id, node_id, variant_id, mailbox_id, status (queued/sending/sent/failed/uncertain/cancelled), scheduled_at, claimed_at, sent_at, attempt, message_id_header, in_reply_to, subject, body_html, body_text, smtp_response, error, msg_ref (unique, for tokens), is_warmup, is_test | INDEX(mailbox_id, status, scheduled_at). |
| `tracked_links` | outbound_message_id, idx, url | |
| `events` | type (open/click/reply/bounce/unsubscribe/ooo/meeting/...), outbound_message_id, campaign_lead_id, lead_id, campaign_id, node_id, variant_id, mailbox_id, occurred_at, ip_hash, user_agent, classification, meta JSON | INDEX(campaign_id, type, occurred_at). |
| `threads` | lead_id, mailbox_id, campaign_lead_id, subject, last_message_at, category, status (unread/read/archived/needs_review), assigned_user_id | |
| `inbound_messages` | mailbox_id, thread_id, lead_id, uidvalidity, uid, message_id_header, in_reply_to, references_text, from_email, subject, text, html_sanitized, kind (reply/ooo/auto/bounce/unmatched), category, category_confidence, category_source (rule/user/ai), dsn_status, ooo_return_at, received_at, raw_size | UNIQUE(mailbox_id, uidvalidity, uid). |
| `notes` | thread_id or lead_id, user_id, body | |
| `suppressions` | value (email or domain), type (email/domain), reason, source, created_by | UNIQUE(value). |
| `validation_cache` | email, status, reason, checked_at | |
| `warmup_messages` | from_mailbox_id, to_mailbox_or_seed_id, token, sent_at, landed_folder, opened_at, rescued_from_spam, replied_at | |
| `seed_accounts` | provider, email, imap_* (encrypted), purpose (warmup/placement/both) | |
| `placement_tests` / `placement_results` | mailbox_id, sample_message, started_at / seed_id, folder, auth_results | |
| `dns_checks` / `blacklist_checks` | domain_id or ip, check, result, details JSON, checked_at | Kept as history. |
| `daily_stats` | date, campaign_id, node_id, variant_id, mailbox_id, user_id, sent, delivered, bounced, opens_h, opens_proxy, clicks_h, replies, positive, unsubscribes, meetings | Rollup table. |
| `notifications` | user_id, type, payload JSON, read_at | |
| `webhooks_out` | url, secret_enc, events JSON, is_active, last_status | |
| `audit_log` | user_id, action, entity, entity_id, ip, meta JSON | |
| `worker_runs` | worker, started_at, finished_at, items_processed, error | Feeds the status page. |
| `settings` | key, value JSON | |

---

## 6. External Interfaces

### 6.1 User Interface (Screens)

1. **Login / 2FA / Setup wizard**
2. **Dashboard** (FR-RPT-1)
3. **Campaigns:** list, create wizard (*Basics → Sequence → Leads → Mailboxes → Schedule → Settings → Review & Launch*), detail (overview, sequence editor, leads table, reports, settings)
4. **Sequence editor:** vertical flow with node cards, variant tabs, preview pane and per-lead preview selector
5. **Leads:** table with filters, tags and validation status; lead detail with timeline
6. **Imports:** upload or URL, mapping, progress, summary
7. **Unified Inbox:** three-pane layout (filters | thread list | thread + lead panel)
8. **Mailboxes:** list with health and usage; mailbox detail (settings, warm-up, health, placement)
9. **Deliverability:** domains, DNS checks, blacklists, placement tests, seed accounts
10. **Reports:** campaigns, steps/variants, mailboxes, team
11. **Suppression list**
12. **Settings:** general, team, categories and rules, webhooks, data retention, system status

### 6.2 Public HTTP Endpoints

| Method | Path | Purpose | Auth |
|---|---|---|---|
| GET | `/o/{token}.gif` | Open pixel | HMAC token |
| GET | `/c/{token}` | Click redirect | HMAC token |
| GET | `/u/{token}` | Unsubscribe page (suppresses) | HMAC token |
| POST | `/u/{token}` | One-click unsubscribe (RFC 8058) | HMAC token |
| POST | `/hooks/meeting/{secret}` | Meeting booked webhook | Secret path + optional signature |
| GET | `/.well-known/mailer-verify` | Tracking host verification | Public |
| GET | `/healthz` | Liveness | Public (no data) |

All other routes require an authenticated session and a CSRF token on state-changing requests.

### 6.3 Mail Protocols

- **SMTP:** submission on 465 (implicit TLS) or 587 (STARTTLS), with AUTH PLAIN/LOGIN; XOAUTH2 for Microsoft (C).
- **IMAP:** 993 TLS. Uses `UID FETCH`, `UID MOVE` (for warm-up spam rescue), `APPEND` (Sent folder) and `IDLE` (not used, since workers are short-lived).
- **DNS:** TXT, MX, A/AAAA, PTR and DNSBL queries through the system resolver.

### 6.4 File Formats

- Import: CSV (UTF-8) and XLSX. Google Sheet as a published CSV URL.
- Export: CSV (UTF-8 with BOM, so it opens correctly in Excel).

---

## 7. Non-Functional Requirements

### 7.1 Performance and Capacity (on shared hosting)

| ID | Requirement |
|---|---|
| NFR-P-1 | Supports **≥ 50 mailboxes, ≥ 100,000 leads, ≥ 50 active campaigns and ≥ 5,000 sends/day**, if the hosting provider's limits allow that volume. |
| NFR-P-2 | A send tick handles ≥ 20 sends in its 50 s budget (local SMTP submission takes about 0.5–2 s per message). |
| NFR-P-3 | The inbox worker syncs 50 mailboxes in ≤ 2 min under normal load (incremental UID fetch, headers first, bodies only for new messages). |
| NFR-P-4 | UI list pages (leads, inbox) render in < 1.5 s at 100k leads. All lists are paginated server-side and every filter column is indexed. |
| NFR-P-5 | Tracking endpoints: < 100 ms p95 server time. |
| NFR-P-6 | Memory: each worker run stays under 256 MB RSS. Imports stream rows instead of loading whole files. |

### 7.2 Reliability

| ID | Requirement |
|---|---|
| NFR-R-1 | **No duplicate sends** (FR-SND-2). No sends after a stop condition is known in the DB (FR-SND-7). |
| NFR-R-2 | Worker crashes never corrupt state. All state changes are transactional, and a worker run can be killed at any point. |
| NFR-R-3 | The system degrades safely when IMAP is unavailable: sending continues, but a mailbox whose IMAP has not synced in more than 2 h **pauses its follow-ups**, so it doesn't follow up on leads who may already have replied. This is configurable. |
| NFR-R-4 | Missed ticks (cron down) are caught up without bursts. Overdue messages are spread out by the normal throttling, never sent all at once. |

### 7.3 Security

| ID | Requirement |
|---|---|
| NFR-S-1 | Mailbox and seed credentials, TOTP secrets and webhook secrets are encrypted with AES-256-GCM. The key is in an env var, outside the web root and outside the DB. |
| NFR-S-2 | HTTPS only (Let's Encrypt via DirectAdmin), with HSTS on the app host. |
| NFR-S-3 | Helmet security headers and a strict CSP on the app. Inbound email HTML is rendered in a sandboxed iframe (no scripts, no same-origin). |
| NFR-S-4 | CSRF protection, input validation (Zod) on all inputs, parameterized queries only (Knex), and output escaping in templates. |
| NFR-S-5 | Tokens in tracking and unsubscribe URLs are HMAC-SHA256 signed and truncated. They reveal no lead PII. |
| NFR-S-6 | Uploaded files are stored outside the web root and deleted after the import finishes (the error report is kept for 7 days). |
| NFR-S-7 | Dependencies are pinned with a lockfile. `npm audit` runs before each deploy. |
| NFR-S-8 | `.env`, logs and backups are never inside `public_html` or any web-served directory. |

### 7.4 Usability

| ID | Requirement |
|---|---|
| NFR-U-1 | A first campaign can be launched within 15 minutes of setup by following the wizard. |
| NFR-U-2 | Every blocking error explains *why* and *how to fix it* (e.g. "SPF does not include 1.2.3.4 – add `ip4:1.2.3.4` to your SPF record"). |
| NFR-U-3 | Destructive actions need confirmation and show their impact (e.g. "This stops 342 active leads"). |

### 7.5 Maintainability

| ID | Requirement |
|---|---|
| NFR-M-1 | The code is modular (`/src/modules/{mailboxes,imports,campaigns,sequencer,sender,inbox,tracking,deliverability,reports,…}`) and the domain logic is independent of Express. |
| NFR-M-2 | Unit tests cover: template rendering (variables, spintax, conditionals, escaping), scheduling and time-zone math, DSN/OOO parsing and categorization rules, branch evaluation, and A/B assignment and stats. The DSN/OOO/categorization tests use a **fixture corpus** of real-world samples. |
| NFR-M-3 | Integration tests use a local SMTP/IMAP test server (e.g. GreenMail or smtp4dev in Docker on the developer machine) for full send → reply → stop flows. |
| NFR-M-4 | Database changes are made only through Knex migrations. |
| NFR-M-5 | Configuration comes from `.env` (Appendix E). |

### 7.6 Observability

| ID | Requirement |
|---|---|
| NFR-O-1 | Structured JSON logs (pino) per process go to `~/mailer/logs/`, rotated daily and kept for 14 days. |
| NFR-O-2 | Each worker run writes a row to `worker_runs` (FR-SET-5). |

---

## 8. Deployment (Zero-Cost)

### 8.1 Recommended: Existing DirectAdmin Hosting

| Item | How | Cost |
|---|---|---|
| App hosting | DirectAdmin → *Setup Node.js App* (CloudLinux/Passenger): app root `~/mailer`, URL `app.yourdomain.com`, startup file `server.js`, Node 22/24 | Included |
| Database | DirectAdmin → MySQL Management → create DB and user | Included |
| Background jobs | DirectAdmin → Cron Jobs (§8.3) | Included |
| SSL | DirectAdmin → Let's Encrypt for `app.` and each `track.` subdomain | Free |
| Mail | Existing DirectAdmin mailboxes | Included |
| Backups | Cron `mysqldump` + DirectAdmin backups | Included |
| Code deploy | Git (if SSH is available) or upload a zip via File Manager; then `npm ci --omit=dev` from the Node.js App panel or SSH | Free |

### 8.2 Setup Steps

1. Create the subdomain `app.<domain>` and issue a Let's Encrypt certificate.
2. Create the MySQL database and user.
3. Create the Node.js app in DirectAdmin (Node 22/24, root `~/mailer`, startup `server.js`) and set the environment variables (Appendix E) in the panel.
4. Upload the code and run `npm ci --omit=dev`, then `npm run migrate`.
5. Open `https://app.<domain>`, run the setup wizard and create the Owner account.
6. Add the cron jobs (§8.3), using the **absolute path of the Node binary from the app's virtual environment**, shown in the Node.js App panel (e.g. `/home/USER/nodevenv/mailer/22/bin/node`).
7. For each sending domain: check SPF, DKIM (DirectAdmin → Email → DKIM, enabled) and DMARC; create `track.<domain>`, route it to the app (§8.4) and issue SSL.
8. Add mailboxes (DirectAdmin preset) and test the connection; run the health check and blacklist check.
9. Check the status page to confirm that all workers are running.

### 8.3 Cron Entries

```cron
# Send worker – every minute
* * * * *    /home/USER/nodevenv/mailer/22/bin/node /home/USER/mailer/bin/worker.js send     >> /home/USER/mailer/logs/cron.log 2>&1
# Inbox sync – every 2 minutes
*/2 * * * *  /home/USER/nodevenv/mailer/22/bin/node /home/USER/mailer/bin/worker.js inbox    >> /home/USER/mailer/logs/cron.log 2>&1
# Maintenance – every 15 minutes
*/15 * * * * /home/USER/nodevenv/mailer/22/bin/node /home/USER/mailer/bin/worker.js maintain >> /home/USER/mailer/logs/cron.log 2>&1
# Health, blacklist, cleanup – daily 03:10
10 3 * * *   /home/USER/nodevenv/mailer/22/bin/node /home/USER/mailer/bin/worker.js health   >> /home/USER/mailer/logs/cron.log 2>&1
# DB backup – daily 03:40, keep 14
40 3 * * *   /home/USER/mailer/bin/backup.sh >> /home/USER/mailer/logs/cron.log 2>&1
```

If the host only allows 5-minute cron, set `SEND_TICK_BUDGET_S=280` and use `*/5`. Throughput stays adequate because the per-mailbox gaps are minutes long anyway.

**Fallback trigger:** `bin/worker.js` logic is also exposed at `POST /internal/tick/{worker}` (protected by `CRON_SECRET`), so cron can use `curl` if running the Node binary from cron isn't possible.

### 8.4 Tracking Hosts on DirectAdmin

The app chooses tracking behavior from the `Host` header (FR-TD-2). How a `track.<domain>` subdomain is routed to the Node app depends on the host's Passenger/CloudLinux setup. Candidate methods, to be confirmed in Phase 0:

- (a) register an additional Node.js app entry for the subdomain that points to the same app root;
- (b) a domain pointer or alias;
- (c) a `.htaccess` reverse proxy, if `mod_proxy` is allowed.

If none works, the fallback is a single shared tracking host on the app's own domain (with a launch-checklist warning).

### 8.5 Alternative Free Options (if shared hosting limits block the project)

- **Run the workers on an always-on free VM** (e.g. Oracle Cloud Always Free) or a spare local PC. The DB and UI can stay on DirectAdmin, if remote MySQL access is allowed, or move as well. No code changes are needed (REQ-ARCH-4).
- **Serverless platforms are not recommended:** short timeouts, no long SMTP/IMAP sessions, and limited cron on free tiers.

---

## 9. Compliance and Acceptable Use

| ID | Requirement |
|---|---|
| CMP-1 | Every campaign email can include sender identity and a working opt-out (FR-UNS-*). The company postal address footer is available as `{{company_address}}` and recommended for CAN-SPAM. |
| CMP-2 | **GDPR/UK GDPR (if leads are in the EU/UK):** the user is responsible for a lawful basis (usually legitimate interest for B2B). The system supports data subject requests: **export a lead's data** and **erase a lead**, keeping only a hashed email in suppressions so they're never contacted again. |
| CMP-3 | IP addresses from tracking events are stored **hashed or truncated** by default. Retention is configurable (default 12 months for events and 24 months for inbound message bodies). |
| CMP-4 | Unsubscribes are honored immediately (well inside the legal deadlines). |
| CMP-5 | The system does not support buying or scraping lists. Imports are user-provided data. |
| CMP-6 | The UI shows a one-time notice that the user must comply with their hosting provider's terms, and with the anti-spam laws of their recipients' countries. |

---

## 10. Risks and Mitigations

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R-1 | **Hosting terms of service forbid unsolicited bulk/cold email**, or the provider suspends the account after complaints. | Critical: account suspended, and the mail of every hosted domain could be affected. | Confirm the provider's policy and hourly/daily send limits **before building** (Open Question Q-1). Keep volumes low per mailbox; enforce caps and unsubscribe handling. Consider **separate outreach domains** (not the main business domain). |
| R-2 | **Shared IP reputation:** other customers on the server get the IP blacklisted. | High: deliverability drops for reasons outside your control. | Daily DNSBL monitoring (FR-BL-*), health guards and fast alerts. Ask the host for a dedicated IP if it becomes a recurring problem. |
| R-3 | Using the **main business domain** for cold outreach damages its reputation. | High | Recommend secondary lookalike domains (e.g. `getbrand.com`) with their own mailboxes, SPF, DKIM and DMARC, warmed before use. |
| R-4 | **Passenger/CloudLinux limits** (memory, process count, execution time) kill workers. | Medium | Short bounded worker runs, streaming, chunked imports, DB locks, idempotency, and moving workers to a free VM if needed (§8.5). |
| R-5 | **Cron frequency restricted** to 5 min or more. | Low | Longer time budget per tick (§8.3). |
| R-6 | **Open tracking inflated or blocked** (Apple MPP, image blocking, plain text). | Medium: misleading open metrics and branches. | Proxy classification, reply-first metrics, and warnings on open-based branches (FR-BR-8). |
| R-7 | **Security scanners click links** and trigger false clicks. | Medium | Bot heuristics (FR-TRK-4). |
| R-8 | **Missed replies** (IMAP outage) lead to follow-ups after someone has replied. | High (reputation) | Pre-send recheck, IMAP freshness guard (NFR-R-3), and Junk folder scanning. |
| R-9 | Self-hosted warm-up is **less effective** than commercial warm-up networks. | Medium | Set expectations (§4.19); rely on slow ramp-up, low daily volume and good content. A paid warm-up service could be added later if ever needed. |
| R-10 | **Port 25 outbound blocked**, so SMTP probe validation can't work. | Low | The probe is optional; the free validation pipeline works without it. |

---

## 11. Delivery Phases

| Phase | Content | Exit criteria |
|---|---|---|
| **0 – Spike (2–3 days)** | Confirm on the real hosting: Node version, Passenger behavior, cron with the venv node, MySQL version, SMTP/IMAP to localhost, provider send limits, how to route tracking subdomains (§8.4). | A written spike report; the Open Questions in §12 are answered. |
| **1 – Core sending (MVP)** | Auth/users; mailboxes (DirectAdmin + Gmail presets, test, encryption); CSV/XLSX import with mapping, content fields, dedupe and suppression; templates with variables, fallbacks, spintax, preview and test send; linear sequences with waits and threading; scheduling (windows, lead time zones, caps, throttling, follow-up priority); sending engine; inbox worker with reply, bounce and OOO detection; stop rules; unsubscribe and suppression; basic campaign stats. | A campaign of 3 steps × 2 mailboxes runs end-to-end on the real hosting. Replies stop the sequence, bounces suppress, and OOO pauses and resumes. There are no duplicate sends in a 7-day soak test. |
| **2 – Engagement and inbox** | Branching; A/B variants and auto-winner; open and click tracking with bot classification; custom tracking domains; unified inbox with reply-from-app; reply categorization; notifications; Google Sheet import. | Branch and A/B flows verified with fixtures; the inbox is usable for daily reply handling. |
| **3 – Deliverability suite** | Email validation; DNS health checks and live auth test; blacklist monitoring; health score and guards; ramp-up; peer and seed warm-up; inbox placement tests; mailbox rotation guards. | Health page green for configured domains; warm-up runs for 14 days without errors. |
| **4 – Reporting and polish** | Full reports (campaign, step/variant, mailbox, team), daily rollups, CSV exports, audit log UI, status page, outbound webhooks, M365 OAuth (optional). | All §4.24 reports are available; acceptance tests pass. |

### 11.1 Key Acceptance Tests

1. **AT-1 Reply stops sequence:** a lead replies to Step 1. Step 2 is never sent, status = `replied`, and the thread appears in the inbox categorized.
2. **AT-2 Hard bounce:** sending to a non-existent address on a real domain produces a DSN. It is parsed, the lead is `bounced`, and the address is in suppressions.
3. **AT-3 OOO pause/resume:** an OOO reply saying "back on {date}" puts the lead in `paused_ooo` with `resume_at = date + 1 business day`, and the next step is sent inside the window after that date.
4. **AT-4 Time-zone window:** a lead in `America/New_York` with a 09:00–17:00 window never receives an email outside 09:00–17:00 New York time.
5. **AT-5 Caps:** with a mailbox limit of 20/day and a global cap of 50/hour, no counter is ever exceeded, even with 1,000 due messages.
6. **AT-6 No duplicates:** killing the worker during a send never causes a second copy (the message is marked `uncertain`).
7. **AT-7 Spintax determinism:** previewing and sending the same lead/step gives the same spun text.
8. **AT-8 Branch on click:** a lead who clicks (as a human) takes the Yes branch; a scanner click under 10 s does not.
9. **AT-9 A/B stats:** variant assignment stays within ±5% of the weights over 1,000 leads, and per-variant metrics add up to the step totals.
10. **AT-10 One-click unsubscribe:** POST to the `List-Unsubscribe` URL suppresses the lead without a page view, and no further emails are sent.
11. **AT-11 Per-lead content override:** a lead with `step1_subject` filled in gets that subject. A lead with it empty gets the template subject.

---

## 12. Open Questions

| # | Question | Why it matters |
|---|---|---|
| Q-1 | What are your hosting provider's **outbound email limits** (per hour/day, per account/domain), and does their policy allow cold outreach? | Sets the global caps and is the biggest project risk (R-1). |
| Q-2 | Which **Node.js versions** does the Node.js selector offer, and is **SSH access** available? | Runtime choice and deploy method. |
| Q-3 | **MySQL or MariaDB version?** | Feature availability. |
| Q-4 | What is the minimum **cron interval** allowed? | Worker budgets. |
| Q-5 | How many **sending domains and mailboxes** do you plan to use, and are they separate from your main business domain? | Rotation, warm-up and reputation planning. |
| Q-6 | Will **other team members** use it, and do they need to be isolated from each other's campaigns and inboxes? | Role and permission depth. |
| Q-7 | Do you have **Gmail/Yahoo/Outlook seed accounts** for warm-up and placement tests? | Effectiveness of §4.19 and §4.22. |
| Q-8 | Which **booking tool** do you use (Cal.com, Calendly, other), if any? | Meeting-booked automation (FR-STOP-8). |
| Q-9 | Are recipients in the **EU/UK**? | GDPR features and retention defaults. |
| Q-10 | Should campaign emails default to **plain text** (better deliverability, no open tracking) or **HTML**? | Default campaign settings. |

---

## 13. Appendices

### Appendix A: Sample Import CSV

```csv
email,first_name,last_name,company,title,website,country,timezone,pain_point,icebreaker,step1_subject,step1_body,step2_body
jane@acme.com,Jane,Doe,Acme Inc,Head of Ops,acme.com,US,America/New_York,manual invoicing,"Loved your talk at OpsConf","Quick question about {{company}}","{Hi|Hello} {{first_name}},<br><br>{{icebreaker}}. ...",
omar@beta.io,Omar,Khan,Beta,CTO,beta.io,AE,,slow onboarding,,,,"Following up, {{first_name | ""there""}} ..."
```

Mapping example:

- `email`, `first_name`, `last_name`, `company`, `title`, `website`, `country`, `timezone` → standard fields
- `pain_point` → custom field `{{pain_point}}` (escaped, not spun)
- `icebreaker` → **content field** `{{icebreaker}}` (may contain spintax and variables)
- `step1_subject` → **Step 1 subject override**; `step1_body` → **Step 1 body override**; `step2_body` → **Step 2 body override**
- Empty override cells fall back to the step template. Omar's empty `timezone` is resolved from `country = AE` → `Asia/Dubai`.

### Appendix B: Template Syntax Summary

| Syntax | Example | Result |
|---|---|---|
| Variable | `{{first_name}}` | `Jane` |
| Fallback | `{{first_name \| "there"}}` | `there` if empty |
| Spintax | `{Hi|Hello|Hey}` | one option, seeded per lead and step |
| Nested spintax | `{Hi|Hello {there|friend}}` | `Hello friend` |
| Conditional | `{{#if company}}at {{company}}{{/if}}` | `at Acme Inc` |
| If/else | `{{#if title}}As {{title}}{{else}}As a leader{{/if}}` | |
| Literal brace | `\{not spun\}` | `{not spun}` |
| System | `{{sender_first_name}}`, `{{signature}}`, `{{unsubscribe_link}}`, `{{greeting_time}}`, `{{day_of_week}}`, `{{company_address}}` | |

### Appendix C: Detection Rules (Initial)

**C.1 Bounce / DSN indicators**

- `Content-Type: multipart/report; report-type=delivery-status`
- From local part: `mailer-daemon`, `postmaster`, `mail-delivery-subsystem`
- Subjects: "Undeliverable", "Delivery Status Notification (Failure)", "Mail delivery failed", "Returned mail", "Delivery has failed", "Unzustellbar", "Non remis"
- Hard bounce patterns: `550 5.1.1`, "user unknown", "no such user", "mailbox unavailable", "address rejected", "does not exist", "recipient not found"
- Soft bounce patterns: `4.2.2` mailbox full, `4.7.x` temporary policy, "try again later", "greylist"

**C.2 Auto-reply / OOO indicators**

- Headers: `Auto-Submitted` ≠ `no`; `X-Autoreply`; `X-Autorespond`; `X-Auto-Response-Suppress`; `Precedence: auto_reply|bulk|junk`
- Subject: "Out of Office", "Automatic reply", "Auto-Reply", "Autoreply", "Away from the office", "On leave", "Abwesenheitsnotiz", "Réponse automatique", "Respuesta automática", "Risposta automatica", "Afwezig"
- Body: "I am out of the office", "I'm currently away", "limited access to email", "will respond when I return", "on annual leave", "on vacation", "parental leave"
- Return date phrases: "back on", "return on", "returning", "until", "through", "from … to …"
- Left company: "no longer with", "no longer works", "has left the company", "this mailbox is no longer monitored"

**C.3 Reply category keywords** (applied to the new reply text only, with negation detection)

| Category | Indicative phrases |
|---|---|
| Interested | "sounds good", "interested", "tell me more", "send more info", "let's talk", "happy to chat", "what's the pricing", "how does it work" |
| Meeting | "book a call", "schedule", "calendar", "free on", "available on", "let's meet", "send me a link", "invite" |
| Not interested | "not interested", "no thanks", "no thank you", "not a fit", "we're good", "not for us", "pass" |
| Not now | "not right now", "maybe later", "next quarter", "reach out in", "circle back", "check back" |
| Wrong person / referral | "not the right person", "you should contact", "reach out to", "I've cc'd", "forwarding to" |
| Unsubscribe request | "unsubscribe", "remove me", "take me off", "stop emailing", "do not contact", "opt out" |

All lists can be edited in Settings (FR-CAT-6).

### Appendix D: Lead Enrollment State Machine

```
pending ──first send due──▶ active ⇄ waiting
   │                          │
   │                          ├─ genuine reply ─────────▶ replied        (stop)
   │                          ├─ hard bounce ───────────▶ bounced        (stop + suppress)
   │                          ├─ unsubscribe ───────────▶ unsubscribed   (stop + suppress)
   │                          ├─ meeting signal ────────▶ meeting_booked (stop)
   │                          ├─ OOO (pause mode) ──────▶ paused_ooo ──resume_at──▶ active
   │                          ├─ user pause ────────────▶ paused_manual ──resume──▶ active
   │                          ├─ user stop / left co. ──▶ stopped
   │                          ├─ render/send error ─────▶ error ──fix & retry──▶ active
   │                          └─ reached End node ──────▶ completed
   └─ suppressed / invalid ───▶ stopped (reason recorded)
```

### Appendix E: Environment Variables

| Variable | Example | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | |
| `APP_URL` | `https://app.example.com` | Base URL of the UI. |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASS` | `localhost` / `3306` / … | MySQL connection. |
| `APP_ENC_KEY` | 32-byte base64 | Credential encryption (AES-256-GCM). **Back it up; losing it makes the stored credentials unreadable.** |
| `SESSION_SECRET` | random | Session signing. |
| `TRACKING_SECRET` | random | HMAC for tracking and unsubscribe tokens. |
| `CRON_SECRET` | random | Protects `/internal/tick/*`. |
| `SEND_TICK_BUDGET_S` | `50` | Send worker time budget. |
| `INBOX_TICK_BUDGET_S` | `100` | Inbox worker time budget. |
| `GLOBAL_HOURLY_CAP` / `GLOBAL_DAILY_CAP` | `200` / `1500` | Hosting provider limits (CON-4). |
| `DEFAULT_TIMEZONE` | `UTC` | Fallback zone (set to your own IANA zone). |
| `LOG_DIR` | `/home/USER/mailer/logs` | Outside the web root. |
| `UPLOAD_DIR` | `/home/USER/mailer/uploads` | Outside the web root. |
| `DNS_RESOLVER` | *(empty = system)* | Optional; avoid public resolvers for Spamhaus. |
