'use strict';
/**
 * Mailbox management (FR-MBX-*): presets, create/update with encrypted credentials,
 * connection tests, ramp math, per-mailbox stats and CSV bulk import.
 */
const { parse: parseCsv } = require('csv-parse/sync');
const { DateTime } = require('luxon');
const { db, now, insertId } = require('../../db');
const { encrypt } = require('../../lib/crypto');
const { normalizeEmail, isValidEmail, domainOf } = require('../../lib/email');
const { zoneOr, validZone } = require('../../lib/schedule');
const { testSmtp, testImap } = require('../../services/mail');
const { ensureDomain } = require('../deliverability/domains');
const { WARMING_DAYS_DEFAULT } = require('../deliverability/health');

const DAY = 86400000;

/** Provider presets (FR-MBX-2/3/4). */
const PRESETS = {
  directadmin: {
    label: 'DirectAdmin (cPanel-style hosting)',
    hosts: (domain) => ({ smtp_host: `mail.${domain}`, smtp_port: 465, smtp_secure: 1, imap_host: `mail.${domain}`, imap_port: 993, imap_secure: 1 }),
    help: 'Uses mail.<your-domain> with SSL on 465 (SMTP) and 993 (IMAP). Only the email and password are needed.',
  },
  gmail: {
    label: 'Gmail / Google Workspace',
    hosts: () => ({ smtp_host: 'smtp.gmail.com', smtp_port: 465, smtp_secure: 1, imap_host: 'imap.gmail.com', imap_port: 993, imap_secure: 1 }),
    help: 'Requires 2-Step Verification and an App Password (Google Account → Security → App passwords).',
  },
  smtp: {
    label: 'Other SMTP / IMAP',
    hosts: () => ({}),
    help: 'Enter your provider\'s SMTP and IMAP server details.',
  },
  m365: {
    label: 'Microsoft 365 / Outlook',
    hosts: () => ({ smtp_host: 'smtp.office365.com', smtp_port: 587, smtp_secure: 0, imap_host: 'outlook.office365.com', imap_port: 993, imap_secure: 1 }),
    help: 'Microsoft is retiring basic-auth SMTP; OAuth2 is required and not yet supported.',
    unsupported: true,
  },
};

const int = (v, def, min = 0, max = 1e9) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
/** Checkbox/flag parser. Arrays (hidden "0" + checkbox "1") resolve to their last value. */
const bool = (v) => {
  const x = Array.isArray(v) ? v[v.length - 1] : v;
  return x === true || x === 'on' || x === '1' || x === 1 || x === 'true' ? 1 : 0;
};

/**
 * Effective campaign daily limit with ramp-up (ramp_start + ramp_step per day since ramp_started_at,
 * capped at daily_limit). Mailboxes that are not active yet have limit 0.
 */
function effectiveDailyLimit(mb, at = now()) {
  const limit = Number(mb.daily_limit) || 0;
  if (mb.status !== 'active') return 0;
  if (!Number(mb.ramp_enabled)) return limit;
  const started = Number(mb.ramp_started_at) || at;
  const days = Math.max(0, Math.floor((at - started) / DAY));
  return Math.min(limit, (Number(mb.ramp_start) || 5) + days * (Number(mb.ramp_step) || 2));
}

/** Campaign/manual emails sent today (mailbox timezone) per mailbox id. */
async function sentTodayMap(mailboxes) {
  const out = new Map();
  for (const mb of mailboxes) {
    const start = DateTime.fromMillis(now(), { zone: zoneOr(mb.timezone) }).startOf('day').toMillis();
    const r = await db('outbound_messages').where({ mailbox_id: mb.id, status: 'sent' }).whereIn('kind', ['campaign', 'manual'])
      .andWhere('sent_at', '>=', start).count({ n: '*' }).first();
    out.set(Number(mb.id), Number(r.n));
  }
  return out;
}

/** Normalize form/CSV input into mailbox columns (credentials handled separately). */
function settingsFromInput(input, existing = {}) {
  const tz = String(input.timezone ?? existing.timezone ?? '').trim();
  const min = int(input.min_gap_s, existing.min_gap_s ?? 90, 0, 86400);
  const max = int(input.max_gap_s, existing.max_gap_s ?? 240, 0, 86400);
  return {
    display_name: String(input.display_name ?? existing.display_name ?? '').trim().slice(0, 120),
    daily_limit: int(input.daily_limit, existing.daily_limit ?? 30, 0, 5000),
    min_gap_s: Math.min(min, max),
    max_gap_s: Math.max(min, max),
    weight: int(input.weight, existing.weight ?? 1, 1, 100),
    timezone: validZone(tz) ? tz : null,
    signature_html: input.signature_html !== undefined ? String(input.signature_html).slice(0, 20000) : existing.signature_html ?? null,
    signature_text: input.signature_text !== undefined ? String(input.signature_text).slice(0, 5000) : existing.signature_text ?? null,
    reply_to: input.reply_to !== undefined ? (isValidEmail(input.reply_to) ? normalizeEmail(input.reply_to) : null) : existing.reply_to ?? null,
    save_to_sent: input.save_to_sent !== undefined ? bool(input.save_to_sent) : existing.save_to_sent ?? 0,
    ramp_enabled: input.ramp_enabled !== undefined ? bool(input.ramp_enabled) : existing.ramp_enabled ?? 1,
    ramp_start: int(input.ramp_start, existing.ramp_start ?? 5, 1, 1000),
    ramp_step: int(input.ramp_step, existing.ramp_step ?? 2, 0, 1000),
    warmup_enabled: input.warmup_enabled !== undefined ? bool(input.warmup_enabled) : existing.warmup_enabled ?? 0,
    warmup_daily_target: int(input.warmup_daily_target, existing.warmup_daily_target ?? 15, 1, 100),
  };
}

/** Server/credential columns from input, applying the provider preset. Blank passwords keep existing ones. */
function serverFromInput(input, email, existing = {}) {
  const provider = PRESETS[input.provider] ? input.provider : (existing.provider || 'smtp');
  const preset = PRESETS[provider].hosts(domainOf(email));
  const sameProvider = !!existing.id && existing.provider === provider;
  const pick = (k, def) => {
    const v = input[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
    if (sameProvider && existing[k] !== undefined && existing[k] !== null) return existing[k];
    return preset[k] ?? existing[k] ?? def;
  };
  const smtpUser = String(input.smtp_user || '').trim() || existing.smtp_user || email;
  // Forms send form_submitted=1 so an unchecked "same credentials" box is distinguishable from "not provided".
  const sameAsSmtp = input.form_submitted || input.same_credentials !== undefined ? bool(input.same_credentials) : (existing.id ? 0 : 1);
  const out = {
    provider,
    smtp_host: String(pick('smtp_host', '')).trim(),
    smtp_port: int(pick('smtp_port', 465), 465, 1, 65535),
    smtp_secure: bool(pick('smtp_secure', 1)),
    smtp_user: smtpUser,
    imap_host: String(pick('imap_host', '')).trim(),
    imap_port: int(pick('imap_port', 993), 993, 1, 65535),
    imap_secure: bool(pick('imap_secure', 1)),
    imap_user: sameAsSmtp ? smtpUser : (String(input.imap_user || '').trim() || existing.imap_user || email),
  };
  if (input.smtp_password) out.smtp_pass_enc = encrypt(input.smtp_password);
  const imapPass = sameAsSmtp ? input.smtp_password : input.imap_password;
  if (imapPass) out.imap_pass_enc = encrypt(imapPass);
  return out;
}

/**
 * Create a mailbox. New mailboxes start in 'warming' for WARMING_DAYS_DEFAULT days unless activateNow.
 * @returns {Promise<number>} id
 */
async function createMailbox(input, { userId = null, activateNow = false } = {}) {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) throw Object.assign(new Error('Enter a valid email address.'), { status: 422, expose: true });
  if (await db('mailboxes').where({ email }).first()) throw Object.assign(new Error(`${email} is already connected.`), { status: 422, expose: true });
  if (PRESETS[input.provider]?.unsupported) throw Object.assign(new Error('Microsoft 365 requires OAuth2, which is not supported yet. Use an SMTP/IMAP provider.'), { status: 422, expose: true });
  if (!input.smtp_password) throw Object.assign(new Error('Password is required.'), { status: 422, expose: true });
  const server = serverFromInput(input, email);
  if (!server.smtp_host || !server.imap_host) throw Object.assign(new Error('SMTP and IMAP hosts are required.'), { status: 422, expose: true });
  const t = now();
  const domainId = await ensureDomain(domainOf(email));
  const settings = settingsFromInput(input);
  return insertId('mailboxes', {
    ...settings,
    ...server,
    display_name: settings.display_name || email.split('@')[0],
    domain_id: domainId,
    email,
    status: activateNow ? 'active' : 'warming',
    warming_until: activateNow ? t : t + WARMING_DAYS_DEFAULT * DAY,
    ramp_started_at: activateNow ? t : null,
    warmup_started_at: settings.warmup_enabled ? t : null,
    created_by: userId,
    created_at: t,
    updated_at: t,
  });
}

/** Update mailbox settings (not credentials). */
async function updateMailboxSettings(id, input) {
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) return null;
  const patch = settingsFromInput(input, mb);
  if (patch.warmup_enabled && !mb.warmup_started_at) patch.warmup_started_at = now();
  if (!patch.warmup_enabled) patch.warmup_started_at = null;
  await db('mailboxes').where({ id }).update({ ...patch, updated_at: now() });
  return db('mailboxes').where({ id }).first();
}

/** Update server details/credentials; blank passwords keep the stored ones. */
async function updateMailboxCredentials(id, input) {
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) return null;
  const server = serverFromInput(input, mb.email, mb);
  await db('mailboxes').where({ id }).update({ ...server, consecutive_failures: 0, updated_at: now() });
  return db('mailboxes').where({ id }).first();
}

/**
 * Status transitions: activate | pause | resume | disable | warm.
 */
async function setStatus(id, action) {
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) return null;
  const t = now();
  const patch = { updated_at: t };
  switch (action) {
    case 'activate':
    case 'resume': {
      const warmingLeft = mb.warming_until && Number(mb.warming_until) > t;
      patch.status = action === 'activate' || !warmingLeft ? 'active' : 'warming';
      if (action === 'activate') patch.warming_until = t;
      if (patch.status === 'active' && !mb.ramp_started_at) patch.ramp_started_at = t;
      patch.consecutive_failures = 0;
      patch.last_error = null;
      break;
    }
    case 'pause': patch.status = 'paused'; break;
    case 'disable': patch.status = 'disabled'; break;
    case 'warm': patch.status = 'warming'; patch.warming_until = t + WARMING_DAYS_DEFAULT * DAY; break;
    default: return null;
  }
  await db('mailboxes').where({ id }).update(patch);
  return { ...mb, ...patch };
}

/**
 * Test SMTP + IMAP for a mailbox row (may be unsaved). Detects Sent/Junk folders.
 * @returns {Promise<{smtp:{ok:boolean,error?:string}, imap:{ok:boolean,error?:string,folders?:object}}>}
 */
async function testConnection(mb) {
  const [smtp, imap] = await Promise.all([testSmtp(mb), testImap(mb)]);
  return { smtp, imap };
}

/** Test a stored mailbox and persist results (folders, errors, status recovery). */
async function testAndRecord(id) {
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) return null;
  const r = await testConnection(mb);
  const t = now();
  const patch = { updated_at: t };
  if (r.imap.ok) {
    patch.imap_sent_folder = r.imap.folders?.sent || mb.imap_sent_folder;
    patch.imap_junk_folder = r.imap.folders?.junk || mb.imap_junk_folder;
    patch.imap_last_error = null;
  } else patch.imap_last_error = r.imap.error;
  if (r.smtp.ok) {
    patch.consecutive_failures = 0;
    if (mb.status === 'error') patch.status = mb.warming_until && Number(mb.warming_until) > t ? 'warming' : 'active';
    if (r.imap.ok) patch.last_error = null;
  } else {
    patch.last_error = `SMTP test failed: ${r.smtp.error}`;
    patch.last_error_at = t;
  }
  await db('mailboxes').where({ id }).update(patch);
  return r;
}

/** Job handler 'mailbox.test'. */
async function testMailboxJob({ mailboxId } = {}) {
  const r = await testAndRecord(mailboxId);
  return r ? { smtp: r.smtp.ok, imap: r.imap.ok } : { skipped: true };
}

/** Daily send/bounce/reply series for the last N days. */
async function mailboxStats(id, days = 30) {
  const since = DateTime.now().startOf('day').minus({ days: days - 1 }).toMillis();
  const sent = await db('outbound_messages').where({ mailbox_id: id, status: 'sent' }).whereIn('kind', ['campaign', 'manual'])
    .andWhere('sent_at', '>=', since).select('sent_at');
  const bounced = await db('outbound_messages').where({ mailbox_id: id }).whereNotNull('bounce_type')
    .andWhere('bounced_at', '>=', since).select('bounced_at');
  const replies = await db('events').where({ mailbox_id: id, type: 'reply' }).andWhere('occurred_at', '>=', since).select('occurred_at');
  const labels = [];
  const idx = new Map();
  for (let i = 0; i < days; i++) {
    const d = DateTime.fromMillis(since).plus({ days: i }).toISODate();
    idx.set(d, i);
    labels.push(d);
  }
  const series = () => new Array(days).fill(0);
  const s = series(); const b = series(); const r = series();
  const bump = (arr, ms) => { const k = DateTime.fromMillis(Number(ms)).toISODate(); if (idx.has(k)) arr[idx.get(k)]++; };
  sent.forEach((x) => bump(s, x.sent_at));
  bounced.forEach((x) => bump(b, x.bounced_at));
  replies.forEach((x) => bump(r, x.occurred_at));
  const sum = (arr, n) => arr.slice(-n).reduce((a, c) => a + c, 0);
  return {
    labels, sent: s, bounced: b, replies: r,
    totals: {
      sent7: sum(s, 7), bounced7: sum(b, 7), replies7: sum(r, 7),
      sent30: sum(s, days), bounced30: sum(b, days), replies30: sum(r, days),
    },
  };
}

/**
 * Bulk-create mailboxes from CSV text (FR-MBX-12). Columns: email,password[,display_name,smtp_host,smtp_port,imap_host,imap_port,daily_limit,provider]
 * @returns {Promise<{created:number, errors:{row:number,email:string,error:string}[]}>}
 */
async function bulkCreate(csvText, { userId = null, defaultProvider = 'directadmin', activateNow = false } = {}) {
  let rows;
  try {
    rows = parseCsv(csvText, { columns: (h) => h.map((c) => String(c).trim().toLowerCase().replace(/\s+/g, '_')), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch (err) {
    throw Object.assign(new Error(`Could not parse CSV: ${err.message}`), { status: 422, expose: true });
  }
  const result = { created: 0, errors: [] };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const input = {
      email: r.email, smtp_password: r.password || r.smtp_password, display_name: r.display_name || r.name || '',
      provider: r.provider || (r.smtp_host ? 'smtp' : defaultProvider),
      smtp_host: r.smtp_host, smtp_port: r.smtp_port, imap_host: r.imap_host || r.smtp_host, imap_port: r.imap_port,
      daily_limit: r.daily_limit, same_credentials: '1',
    };
    try {
      await createMailbox(input, { userId, activateNow });
      result.created++;
    } catch (err) {
      result.errors.push({ row: i + 2, email: r.email || '', error: err.message });
    }
  }
  return result;
}

module.exports = {
  PRESETS, effectiveDailyLimit, sentTodayMap, settingsFromInput, serverFromInput, createMailbox, updateMailboxSettings,
  updateMailboxCredentials, setStatus, testConnection, testAndRecord, testMailboxJob, mailboxStats, bulkCreate,
};
