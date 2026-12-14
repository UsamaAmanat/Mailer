'use strict';
/**
 * Daily statistics rollup (FR-RPT-8). Recomputes whole UTC days into
 * `daily_stats`, idempotently (delete + insert per day).
 *
 * Dimensions: day × campaign × node × variant × mailbox (user = campaign owner).
 * Attribution rules (SRS §4.24.1):
 *   sent          message accepted by SMTP (sent_at in day); SMTP-rejected hard bounces also count as sent
 *   bounced       bounce_type set, by bounced_at day
 *   opens/clicks  unique per message, counted on the day of the FIRST human event (probable_bot excluded)
 *   opens_proxy   unique per message, first proxy (Apple MPP) open
 *   replies       unique per enrollment, on the day of the first genuine reply
 *   positive      replies whose (current) category is positive (interested / meeting)
 *   unsubscribes  unique lead per day; meetings: unique lead per day
 */
const { db, now } = require('../../db');
const { POSITIVE_CATEGORIES } = require('../../lib/constants');

const DAY = 86400000;
const METRICS = ['sent', 'bounced', 'opens', 'opens_proxy', 'clicks', 'replies', 'positive', 'unsubscribes', 'meetings'];

/** UTC day key for an instant. */
function dayKeyUTC(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** [start, end) epoch ms of a UTC day key. */
function dayBounds(day) {
  const start = Date.parse(`${day}T00:00:00.000Z`);
  return [start, start + DAY];
}

function chunk(arr, n = 500) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function humanFilter(q) {
  return q.where((w) => w.whereNull('classification').orWhere('classification', 'human'));
}

/**
 * Messages whose FIRST event of a type/classification falls in [start, end).
 * @returns {Promise<Array<{id:number, first:number}>>}
 */
async function firstEventByMessage(type, cls, start, end) {
  const applyCls = (q) => (cls === 'human' ? humanFilter(q) : q.where('classification', cls));
  const candidates = await applyCls(db('events').where({ type }).whereNotNull('outbound_message_id')
    .andWhere('occurred_at', '>=', start).andWhere('occurred_at', '<', end)).distinct('outbound_message_id');
  const ids = candidates.map((r) => Number(r.outbound_message_id));
  const out = [];
  for (const part of chunk(ids)) {
    const rows = await applyCls(db('events').where({ type }).whereIn('outbound_message_id', part))
      .groupBy('outbound_message_id').select('outbound_message_id').min({ first: 'occurred_at' });
    rows.forEach((r) => { if (Number(r.first) >= start && Number(r.first) < end) out.push({ id: Number(r.outbound_message_id), first: Number(r.first) }); });
  }
  return out;
}

/** Load outbound messages (campaign kind) by id -> Map(id -> dims). */
async function messageDims(ids) {
  const map = new Map();
  for (const part of chunk([...new Set(ids)])) {
    const rows = await db('outbound_messages').whereIn('id', part).where({ kind: 'campaign' })
      .select('id', 'campaign_id', 'node_id', 'variant_id', 'mailbox_id', 'campaign_lead_id', 'lead_id');
    rows.forEach((r) => map.set(Number(r.id), r));
  }
  return map;
}

function keyOf(d) {
  return `${Number(d.campaign_id) || 0}|${Number(d.node_id) || 0}|${Number(d.variant_id) || 0}|${Number(d.mailbox_id) || 0}`;
}

/**
 * Compute daily_stats rows for one UTC day (without writing).
 * @param {string} day YYYY-MM-DD
 * @returns {Promise<object[]>} rows shaped like daily_stats (without id)
 */
async function computeDayRows(day) {
  const [start, end] = dayBounds(day);
  const acc = new Map();
  const bump = (dims, metric, n = 1) => {
    const k = keyOf(dims);
    if (!acc.has(k)) {
      const [campaign_id, node_id, variant_id, mailbox_id] = k.split('|').map(Number);
      const row = { day, campaign_id, node_id, variant_id, mailbox_id, user_id: 0 };
      METRICS.forEach((m) => { row[m] = 0; });
      acc.set(k, row);
    }
    acc.get(k)[metric] += Number(n) || 0;
  };

  // ---- sent
  const sent = await db('outbound_messages').where({ kind: 'campaign' })
    .andWhere((w) => w.where((a) => a.where('sent_at', '>=', start).andWhere('sent_at', '<', end))
      .orWhere((b) => b.whereNull('sent_at').whereNotNull('bounce_type').andWhere('bounced_at', '>=', start).andWhere('bounced_at', '<', end)))
    .groupBy('campaign_id', 'node_id', 'variant_id', 'mailbox_id')
    .select('campaign_id', 'node_id', 'variant_id', 'mailbox_id').count({ n: '*' });
  sent.forEach((r) => bump(r, 'sent', r.n));

  // ---- bounced
  const bounced = await db('outbound_messages').where({ kind: 'campaign' }).whereNotNull('bounce_type')
    .andWhere('bounced_at', '>=', start).andWhere('bounced_at', '<', end)
    .groupBy('campaign_id', 'node_id', 'variant_id', 'mailbox_id')
    .select('campaign_id', 'node_id', 'variant_id', 'mailbox_id').count({ n: '*' });
  bounced.forEach((r) => bump(r, 'bounced', r.n));

  // ---- opens / proxy opens / clicks (unique per message, first event)
  for (const [metric, type, cls] of [['opens', 'open', 'human'], ['opens_proxy', 'open', 'proxy'], ['clicks', 'click', 'human']]) {
    const firsts = await firstEventByMessage(type, cls, start, end);
    const dims = await messageDims(firsts.map((f) => f.id));
    firsts.forEach((f) => { const d = dims.get(f.id); if (d) bump(d, metric); });
  }

  // ---- replies (unique per enrollment, first reply)
  const replied = new Map(); // campaign_lead_id -> { at, cl }
  const byReplyAt = await db('campaign_leads').whereNotNull('replied_at')
    .andWhere('replied_at', '>=', start).andWhere('replied_at', '<', end)
    .select('id', 'campaign_id', 'mailbox_id', 'lead_id', 'reply_category', 'replied_at');
  byReplyAt.forEach((cl) => replied.set(Number(cl.id), { at: Number(cl.replied_at), cl }));
  // enrollments without replied_at (e.g. "continue on reply") but with reply events
  const evCandidates = await db('events').where({ type: 'reply' }).whereNotNull('campaign_lead_id')
    .andWhere('occurred_at', '>=', start).andWhere('occurred_at', '<', end).distinct('campaign_lead_id');
  for (const part of chunk(evCandidates.map((r) => Number(r.campaign_lead_id)).filter((id) => !replied.has(id)))) {
    const firsts = await db('events').where({ type: 'reply' }).whereIn('campaign_lead_id', part)
      .groupBy('campaign_lead_id').select('campaign_lead_id').min({ first: 'occurred_at' });
    const cls = await db('campaign_leads').whereIn('id', part).whereNull('replied_at')
      .select('id', 'campaign_id', 'mailbox_id', 'lead_id', 'reply_category');
    const clMap = new Map(cls.map((c) => [Number(c.id), c]));
    firsts.forEach((f) => {
      const cl = clMap.get(Number(f.campaign_lead_id));
      if (cl && Number(f.first) >= start && Number(f.first) < end) replied.set(Number(cl.id), { at: Number(f.first), cl });
    });
  }
  if (replied.size) {
    const ids = [...replied.keys()];
    // attribution: the reply event's message, else the last message sent before the reply
    const replyMsg = new Map();
    const latestCategory = new Map();
    for (const part of chunk(ids)) {
      const evs = await db('events').where({ type: 'reply' }).whereIn('campaign_lead_id', part).whereNotNull('outbound_message_id')
        .orderBy('occurred_at', 'asc').select('campaign_lead_id', 'outbound_message_id');
      evs.forEach((e) => { if (!replyMsg.has(Number(e.campaign_lead_id))) replyMsg.set(Number(e.campaign_lead_id), Number(e.outbound_message_id)); });
      const msgs = await db('outbound_messages').whereIn('campaign_lead_id', part).where({ kind: 'campaign' }).whereNotNull('sent_at')
        .orderBy('sent_at', 'asc').select('id', 'campaign_lead_id', 'sent_at');
      // ascending order: the last assignment is the latest message sent before the reply
      msgs.forEach((m) => {
        const r = replied.get(Number(m.campaign_lead_id));
        if (r && Number(m.sent_at) <= r.at) replyMsg.set(`cand:${m.campaign_lead_id}`, Number(m.id));
      });
      const cats = await db('inbound_messages').whereIn('campaign_lead_id', part).whereNotNull('category')
        .orderBy('received_at', 'asc').select('campaign_lead_id', 'category');
      cats.forEach((c) => latestCategory.set(Number(c.campaign_lead_id), c.category));
    }
    const msgIds = [];
    ids.forEach((id) => { const m = replyMsg.get(id) || replyMsg.get(`cand:${id}`); if (m) msgIds.push(m); });
    const dims = await messageDims(msgIds);
    for (const id of ids) {
      const { cl } = replied.get(id);
      const mid = replyMsg.get(id) || replyMsg.get(`cand:${id}`);
      const d = (mid && dims.get(mid)) || { campaign_id: cl.campaign_id, node_id: 0, variant_id: 0, mailbox_id: cl.mailbox_id };
      bump(d, 'replies');
      const cat = cl.reply_category || latestCategory.get(id);
      if (cat && POSITIVE_CATEGORIES.includes(cat)) bump(d, 'positive');
    }
  }

  // ---- unsubscribes (unique lead per day)
  const unsubs = await db('events').where({ type: 'unsubscribe' }).andWhere('occurred_at', '>=', start).andWhere('occurred_at', '<', end)
    .orderBy('occurred_at', 'asc').select('lead_id', 'campaign_id', 'outbound_message_id', 'mailbox_id');
  const unsubDims = await messageDims(unsubs.map((u) => u.outbound_message_id).filter(Boolean).map(Number));
  const seenUnsub = new Set();
  unsubs.forEach((u) => {
    const k = u.lead_id ? `l${u.lead_id}` : null;
    if (k && seenUnsub.has(k)) return;
    if (k) seenUnsub.add(k);
    const d = (u.outbound_message_id && unsubDims.get(Number(u.outbound_message_id))) || { campaign_id: u.campaign_id, mailbox_id: u.mailbox_id };
    bump(d, 'unsubscribes');
  });

  // ---- meetings (unique lead per day)
  const meetings = await db('events').where({ type: 'meeting' }).andWhere('occurred_at', '>=', start).andWhere('occurred_at', '<', end)
    .orderBy('occurred_at', 'asc').select('lead_id', 'campaign_id');
  const seenMeet = new Set();
  for (const m of meetings) {
    const k = m.lead_id ? `l${m.lead_id}` : null;
    if (k && seenMeet.has(k)) continue;
    if (k) seenMeet.add(k);
    let d = { campaign_id: m.campaign_id };
    const clq = db('campaign_leads').where({ lead_id: m.lead_id || 0 }).orderBy('updated_at', 'desc');
    if (m.campaign_id) clq.andWhere({ campaign_id: m.campaign_id });
    else clq.andWhere({ status: 'meeting_booked' });
    const cl = m.lead_id ? await clq.first('campaign_id', 'mailbox_id') : null;
    if (cl) d = { campaign_id: cl.campaign_id, mailbox_id: cl.mailbox_id };
    bump(d, 'meetings');
  }

  // ---- owners
  const rows = [...acc.values()];
  const campaignIds = [...new Set(rows.map((r) => r.campaign_id).filter(Boolean))];
  const owners = new Map();
  for (const part of chunk(campaignIds)) {
    (await db('campaigns').whereIn('id', part).select('id', 'owner_user_id')).forEach((c) => owners.set(Number(c.id), Number(c.owner_user_id) || 0));
  }
  rows.forEach((r) => { r.user_id = owners.get(r.campaign_id) || 0; });
  return rows.filter((r) => METRICS.some((m) => r[m] > 0));
}

/** Recompute and store one day. Returns number of rows written. */
async function rollupDay(day) {
  const rows = await computeDayRows(day);
  await db.transaction(async (trx) => {
    await trx('daily_stats').where({ day }).del();
    for (const part of chunk(rows, 200)) await trx('daily_stats').insert(part);
  });
  return rows.length;
}

/**
 * Worker step: recompute the last `days` UTC days (default 3, including today).
 * @param {{deadline?:number, days?:number}} opts
 * @returns {Promise<number>} rows written
 */
async function runRollup({ deadline = now() + 60000, days = 3 } = {}) {
  let written = 0;
  const today = Date.parse(`${dayKeyUTC(now())}T00:00:00.000Z`);
  for (let i = 0; i < days; i++) {
    if (now() >= deadline) break;
    written += await rollupDay(dayKeyUTC(today - i * DAY));
  }
  return written;
}

module.exports = { runRollup, rollupDay, computeDayRows, dayKeyUTC, dayBounds, METRICS, DAY };
