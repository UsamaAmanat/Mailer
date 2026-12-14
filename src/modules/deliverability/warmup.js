'use strict';
/**
 * Self-hosted warm-up (FR-WU-*). Every maintenance tick (≈15 min):
 *   1. promote finished 'warming' mailboxes and apply health guards
 *   2. send a paced number of natural-looking emails between pool mailboxes (warmup_enabled=1)
 *      and to seed accounts, following a ramp (2/day -> warmup_daily_target)
 *   3. on the recipient side (IMAP): find warm-up mail by the X-WU-Token header, mark read,
 *      rescue from Junk to Inbox, flag some, reply to ~35%, then delete it
 *
 * Warm-up messages carry header `X-WU-Token` (the inbox sync ignores them) and are recorded as
 * outbound_messages kind 'warmup' so global hourly/daily caps include them; never in campaign stats.
 */
const { DateTime } = require('luxon');
const { db, now, insertId } = require('../../db');
const config = require('../../config');
const log = require('../../lib/logger')('worker:warmup');
const { spin } = require('../../lib/template');
const { randomAlnum } = require('../../lib/crypto');
const { zoneOr } = require('../../lib/schedule');
const { getSetting } = require('../../services/settings');
const { createSmtpTransport, createImapClient, findSpecialFolders, describeError } = require('../../services/mail');
const { SUBJECTS, BODIES, REPLIES } = require('./data/warmup-templates');

const DAY = 86400000;
const RAMP_START = 2;
const RAMP_STEP = 2;
const DAY_START_HOUR = 8;
const DAY_END_HOUR = 19;
const TICK_MIN = 15;
const REPLY_RATE = 0.35;
const FLAG_RATE = 0.2;
const MISSING_AFTER_MS = 6 * 3600000;

/**
 * Warm-up emails a mailbox should send today (ramp: 2/day, +2 per day, capped at target).
 * @param {object} mb mailbox row
 * @param {number} at epoch ms
 */
function warmupQuota(mb, at = now()) {
  if (!Number(mb.warmup_enabled)) return 0;
  const started = Number(mb.warmup_started_at) || at;
  const days = Math.max(0, Math.floor((at - started) / DAY));
  const target = Math.max(1, Number(mb.warmup_daily_target) || 15);
  return Math.min(target, RAMP_START + days * RAMP_STEP);
}

/** Ramp day number (1-based) for display. */
function rampDay(mb, at = now()) {
  if (!mb.warmup_started_at) return 0;
  return Math.floor((at - Number(mb.warmup_started_at)) / DAY) + 1;
}

/**
 * Probability-based pacing: spread `remaining` sends over the ticks left in today's window.
 * @returns {boolean}
 */
function shouldSendNow(remaining, at, tz, rand = Math.random) {
  if (remaining <= 0) return false;
  const dt = DateTime.fromMillis(at, { zone: zoneOr(tz) });
  if (dt.weekday === 7 || dt.hour < DAY_START_HOUR || dt.hour >= DAY_END_HOUR) return false;
  const end = dt.set({ hour: DAY_END_HOUR, minute: 0, second: 0, millisecond: 0 });
  const ticksLeft = Math.max(1, Math.ceil(end.diff(dt, 'minutes').minutes / TICK_MIN));
  return rand() < remaining / ticksLeft;
}

function pick(arr, rand = Math.random) {
  return arr[Math.floor(rand() * arr.length)];
}

function firstName(nameOrEmail) {
  const s = String(nameOrEmail || '').trim();
  if (!s) return 'there';
  if (s.includes('@')) {
    const local = s.split('@')[0].split(/[._-]/)[0];
    return local ? local.charAt(0).toUpperCase() + local.slice(1) : 'there';
  }
  return s.split(/\s+/)[0];
}

function fill(tpl, vars, seed) {
  return spin(tpl, seed).replace(/\{\{first\}\}/g, vars.first).replace(/\{\{me\}\}/g, vars.me).replace(/^\s+/, '');
}

/** Global send caps (shared with the engine): returns true if another email may be sent now. */
async function underGlobalCaps() {
  const sending = await getSetting('sending');
  if (sending.paused) return false;
  const t = now();
  const hourly = Number(sending.global_hourly_cap ?? config.caps.globalHourly) || 0;
  const daily = Number(sending.global_daily_cap ?? config.caps.globalDaily) || 0;
  if (hourly) {
    const r = await db('outbound_messages').where({ status: 'sent' }).andWhere('sent_at', '>=', t - 3600000).count({ n: '*' }).first();
    if (Number(r.n) >= hourly) return false;
  }
  if (daily) {
    const start = DateTime.fromMillis(t, { zone: 'UTC' }).startOf('day').toMillis();
    const r = await db('outbound_messages').where({ status: 'sent' }).andWhere('sent_at', '>=', start).count({ n: '*' }).first();
    if (Number(r.n) >= daily) return false;
  }
  return true;
}

async function sentToday(mb, at) {
  const start = DateTime.fromMillis(at, { zone: zoneOr(mb.timezone) }).startOf('day').toMillis();
  const r = await db('warmup_messages').where({ from_mailbox_id: mb.id, is_reply: 0 }).andWhere('sent_at', '>=', start).count({ n: '*' }).first();
  return Number(r.n);
}

/** Send one warm-up email (or reply) and record it. */
async function sendWarmupEmail(transport, from, to, { subject, text, inReplyTo = null, isReply = false }) {
  const token = randomAlnum(16);
  const domain = from.email.split('@')[1];
  const messageId = `<${randomAlnum(12)}.${token}@${domain}>`;
  const body = `${text}\n\nRef ${token.slice(0, 8)}`;
  await transport.sendMail({
    from: { name: from.display_name || firstName(from.email), address: from.email },
    to: to.email,
    subject,
    text: body,
    messageId,
    inReplyTo: inReplyTo || undefined,
    references: inReplyTo || undefined,
    headers: { 'X-WU-Token': token },
  });
  const t = now();
  await insertId('warmup_messages', {
    from_mailbox_id: from.id, to_mailbox_id: to.kind === 'mailbox' ? to.id : null, to_seed_id: to.kind === 'seed' ? to.id : null,
    to_email: to.email, token, message_id_header: messageId, subject, is_reply: isReply ? 1 : 0, sent_at: t, created_at: t,
  });
  await insertId('outbound_messages', {
    msg_ref: randomAlnum(20), kind: 'warmup', mailbox_id: from.id, to_email: to.email, status: 'sent', sent_at: t,
    scheduled_at: t, attempt: 1, message_id_header: messageId, in_reply_to: inReplyTo, subject, body_text: body, created_at: t, updated_at: t,
  });
  return { token, messageId };
}

async function loadPool() {
  const pool = await db('mailboxes').where({ warmup_enabled: 1 }).whereNotIn('status', ['disabled', 'error']);
  const seeds = await db('seed_accounts').where({ is_active: 1 }).whereIn('purpose', ['warmup', 'both']);
  return { pool, seeds };
}

function recipientsFor(mb, pool, seeds) {
  const domain = mb.email.split('@')[1];
  const others = pool.filter((p) => Number(p.id) !== Number(mb.id)).map((p) => ({ kind: 'mailbox', id: Number(p.id), email: p.email, name: p.display_name, domain: p.email.split('@')[1] }));
  const seedList = seeds.map((s) => ({ kind: 'seed', id: Number(s.id), email: s.email, name: '', domain: s.email.split('@')[1] }));
  const all = [...others, ...seedList];
  const crossDomain = all.filter((r) => r.domain !== domain);
  return crossDomain.length ? crossDomain : all;
}

/** Sending phase. Returns emails sent. */
async function sendPhase(pool, seeds, deadline, rand) {
  let sent = 0;
  const t = now();
  for (const mb of pool) {
    if (now() > deadline - 3000) break;
    if (mb.status === 'paused') continue;
    if (!mb.warmup_started_at) {
      await db('mailboxes').where({ id: mb.id }).update({ warmup_started_at: t });
      mb.warmup_started_at = t;
    }
    const remaining = warmupQuota(mb, t) - (await sentToday(mb, t));
    if (!shouldSendNow(remaining, t, mb.timezone, rand)) continue;
    const recipients = recipientsFor(mb, pool, seeds);
    if (!recipients.length) continue;
    if (!(await underGlobalCaps())) break;
    const to = pick(recipients, rand);
    const seed = randomAlnum(8);
    const vars = { first: firstName(to.name || to.email), me: firstName(mb.display_name || mb.email) };
    const transport = createSmtpTransport(mb);
    try {
      await sendWarmupEmail(transport, mb, to, { subject: fill(pick(SUBJECTS, rand), vars, seed).replace(/^Re:\s*/i, ''), text: fill(pick(BODIES, rand), vars, seed) });
      sent++;
    } catch (err) {
      const msg = `Warm-up send failed: ${describeError(err)}`;
      await db('mailboxes').where({ id: mb.id }).update({ last_error: msg.slice(0, 1000), last_error_at: now() });
      log.warn({ mailbox: mb.email, err: msg }, 'warm-up send failed');
    } finally {
      transport.close();
    }
  }
  return sent;
}

async function locateToken(client, token, folders) {
  for (const folder of folders.filter(Boolean)) {
    let lock;
    try {
      lock = await client.getMailboxLock(folder);
    } catch {
      continue;
    }
    try {
      const uids = await client.search({ header: { 'x-wu-token': token } }, { uid: true });
      if (uids && uids.length) return { folder, uids };
    } finally {
      lock.release();
    }
  }
  return null;
}

/** Engage with pending warm-up messages in one recipient account. */
async function engageAccount(acct, rows, { mailboxRow = null, deadline, rand }) {
  const client = createImapClient(acct);
  let actions = 0;
  const replies = [];
  try {
    await client.connect();
    const special = await findSpecialFolders(client);
    const junk = acct.imap_junk_folder || special.junk;
    for (const row of rows) {
      if (now() > deadline - 3000) break;
      const found = await locateToken(client, row.token, ['INBOX', junk]);
      const t = now();
      if (!found) {
        if (t - Number(row.sent_at) > MISSING_AFTER_MS) {
          await db('warmup_messages').where({ id: row.id }).update({ landed_folder: 'missing', checked_at: t });
        }
        continue;
      }
      const inSpam = found.folder !== 'INBOX';
      const lock = await client.getMailboxLock(found.folder);
      try {
        const flags = ['\\Seen'];
        if (rand() < FLAG_RATE) flags.push('\\Flagged');
        await client.messageFlagsAdd(found.uids, flags, { uid: true });
        if (inSpam) await client.messageMove(found.uids, 'INBOX', { uid: true });
        else await client.messageDelete(found.uids, { uid: true });
      } finally {
        lock.release();
      }
      if (inSpam) {
        const again = await locateToken(client, row.token, ['INBOX']);
        if (again) {
          const l2 = await client.getMailboxLock('INBOX');
          try { await client.messageDelete(again.uids, { uid: true }); } finally { l2.release(); }
        }
      }
      await db('warmup_messages').where({ id: row.id }).update({
        landed_folder: inSpam ? 'spam' : 'inbox', checked_at: t, opened_at: t, rescued_from_spam: inSpam ? 1 : 0,
      });
      actions++;
      if (mailboxRow && !Number(row.is_reply) && rand() < REPLY_RATE) replies.push(row);
    }
    await client.logout();
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    const msg = `Warm-up IMAP: ${describeError(err)}`.slice(0, 1000);
    if (mailboxRow) await db('mailboxes').where({ id: mailboxRow.id }).update({ imap_last_error: msg });
    else await db('seed_accounts').where({ id: acct.id }).update({ last_error: msg, updated_at: now() });
    log.warn({ account: acct.email, err: msg }, 'warm-up engagement failed');
  }
  return { actions, replies };
}

async function sendReplies(mailboxRow, replies, deadline, rand) {
  if (!replies.length || mailboxRow.status === 'paused') return 0;
  let n = 0;
  const transport = createSmtpTransport(mailboxRow);
  try {
    for (const row of replies) {
      if (now() > deadline - 2000 || !(await underGlobalCaps())) break;
      const original = await db('mailboxes').where({ id: row.from_mailbox_id }).first();
      if (!original) continue;
      const vars = { first: firstName(original.display_name || original.email), me: firstName(mailboxRow.display_name || mailboxRow.email) };
      const subject = /^re:/i.test(row.subject || '') ? row.subject : `Re: ${row.subject || ''}`;
      try {
        await sendWarmupEmail(transport, mailboxRow, { kind: 'mailbox', id: Number(original.id), email: original.email },
          { subject, text: fill(pick(REPLIES, rand), vars, randomAlnum(6)), inReplyTo: row.message_id_header, isReply: true });
        await db('warmup_messages').where({ id: row.id }).update({ replied_at: now() });
        n++;
      } catch (err) {
        await db('mailboxes').where({ id: mailboxRow.id }).update({ last_error: `Warm-up reply failed: ${describeError(err)}`.slice(0, 1000), last_error_at: now() });
        break;
      }
    }
  } finally {
    transport.close();
  }
  return n;
}

/** Engagement phase across all recipient accounts. Returns actions taken. */
async function engagePhase(deadline, rand) {
  let actions = 0;
  const cutoff = now() - 2 * 60000;
  const pending = await db('warmup_messages').whereNull('checked_at').andWhere('sent_at', '<=', cutoff).orderBy('sent_at').limit(500);
  const byMailbox = new Map();
  const bySeed = new Map();
  for (const r of pending) {
    if (r.to_mailbox_id) (byMailbox.get(Number(r.to_mailbox_id)) || byMailbox.set(Number(r.to_mailbox_id), []).get(Number(r.to_mailbox_id))).push(r);
    else if (r.to_seed_id) (bySeed.get(Number(r.to_seed_id)) || bySeed.set(Number(r.to_seed_id), []).get(Number(r.to_seed_id))).push(r);
  }
  for (const [id, rows] of byMailbox) {
    if (now() > deadline - 5000) break;
    const mb = await db('mailboxes').where({ id }).first();
    if (!mb || mb.status === 'disabled') {
      await db('warmup_messages').whereIn('id', rows.map((r) => r.id)).update({ landed_folder: 'missing', checked_at: now() });
      continue;
    }
    const { actions: a, replies } = await engageAccount(mb, rows.slice(0, 50), { mailboxRow: mb, deadline, rand });
    actions += a;
    actions += await sendReplies(mb, replies, deadline, rand);
  }
  for (const [id, rows] of bySeed) {
    if (now() > deadline - 5000) break;
    const seed = await db('seed_accounts').where({ id }).first();
    if (!seed || !seed.is_active) {
      await db('warmup_messages').whereIn('id', rows.map((r) => r.id)).update({ landed_folder: 'missing', checked_at: now() });
      continue;
    }
    const { actions: a } = await engageAccount(seed, rows.slice(0, 50), { deadline, rand });
    actions += a;
  }
  return actions;
}

/**
 * Maintenance worker step.
 * @param {{deadline:number, rand?:Function}} opts
 * @returns {Promise<number>} items processed
 */
async function runWarmupTick({ deadline = now() + 60000, rand = Math.random } = {}) {
  const health = require('./health');
  let items = 0;
  try {
    items += await health.promoteWarming();
    items += await health.applyGuards();
  } catch (err) {
    log.error({ err }, 'guards failed');
  }
  const { pool, seeds } = await loadPool();
  if (pool.length) items += await sendPhase(pool, seeds, deadline, rand);
  if (now() < deadline - 5000) items += await engagePhase(deadline, rand);
  return items;
}

/** Warm-up summary per mailbox for the UI (last 14 days). */
async function warmupSummary(mailboxIds) {
  const since = now() - 14 * DAY;
  const out = new Map();
  if (!mailboxIds.length) return out;
  const sentRows = await db('warmup_messages').whereIn('from_mailbox_id', mailboxIds).andWhere('sent_at', '>=', since)
    .select('from_mailbox_id', 'landed_folder').count({ n: '*' }).groupBy('from_mailbox_id', 'landed_folder');
  const recvRows = await db('warmup_messages').whereIn('to_mailbox_id', mailboxIds).andWhere('sent_at', '>=', since)
    .select('to_mailbox_id').count({ n: '*' }).groupBy('to_mailbox_id');
  for (const id of mailboxIds) out.set(Number(id), { sent: 0, received: 0, inbox: 0, spam: 0, missing: 0, pending: 0 });
  for (const r of sentRows) {
    const s = out.get(Number(r.from_mailbox_id));
    const n = Number(r.n);
    s.sent += n;
    if (r.landed_folder === 'inbox') s.inbox += n;
    else if (r.landed_folder === 'spam') s.spam += n;
    else if (r.landed_folder === 'missing') s.missing += n;
    else s.pending += n;
  }
  for (const r of recvRows) out.get(Number(r.to_mailbox_id)).received += Number(r.n);
  return out;
}

module.exports = { runWarmupTick, warmupQuota, rampDay, shouldSendNow, warmupSummary, firstName, RAMP_START, RAMP_STEP };
