'use strict';
/**
 * Campaign statistics computed with grouped queries (no N+1):
 * list rows, overview funnel, per-node lead counts, branch counts, variant stats.
 */
const { DateTime } = require('luxon');
const { db, j } = require('../../db');
const { POSITIVE_CATEGORIES, ENROLLMENT_FINAL } = require('../../lib/constants');
const { buildGraph, subtreeIds } = require('./sequence');

function toMap(rows, key = 'campaign_id', val = 'n') {
  return new Map(rows.map((r) => [Number(r[key]), Number(r[val] || 0)]));
}

/** Per-campaign stats for a list of ids: { [id]: { leads, contacted, sent, replies, positive, bounced } } */
async function listStats(ids) {
  const out = {};
  if (!ids.length) return out;
  const [leads, contacted, sent, bounced, replies, positive] = await Promise.all([
    db('campaign_leads').whereIn('campaign_id', ids).groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
    db('campaign_leads').whereIn('campaign_id', ids).where('steps_sent', '>', 0).groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
    db('outbound_messages').whereIn('campaign_id', ids).where({ kind: 'campaign', status: 'sent' }).groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
    db('outbound_messages').whereIn('campaign_id', ids).where({ kind: 'campaign' }).whereNotNull('bounce_type').groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
    db('campaign_leads').whereIn('campaign_id', ids).whereNotNull('replied_at').groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
    db('campaign_leads').whereIn('campaign_id', ids)
      .where((w) => w.whereIn('reply_category', POSITIVE_CATEGORIES).orWhere('status', 'meeting_booked'))
      .groupBy('campaign_id').select('campaign_id').count({ n: '*' }),
  ]);
  const m = { leads: toMap(leads), contacted: toMap(contacted), sent: toMap(sent), bounced: toMap(bounced), replies: toMap(replies), positive: toMap(positive) };
  for (const id of ids.map(Number)) {
    out[id] = Object.fromEntries(Object.entries(m).map(([k, map]) => [k, map.get(id) || 0]));
  }
  return out;
}

/** Overview metrics, funnel and status breakdown for one campaign. */
async function overview(campaignId) {
  const base = () => db('campaign_leads').where({ campaign_id: campaignId });
  const cnt = async (qb) => Number((await qb.count({ n: '*' }).first()).n);
  const msgBase = () => db('outbound_messages').where({ campaign_id: campaignId, kind: 'campaign' });
  const [enrolled, contacted, replied, interested, meetings, sent, bounced, opened, clicked, unsub, statusRows] = await Promise.all([
    cnt(base()),
    cnt(base().where('steps_sent', '>', 0)),
    cnt(base().whereNotNull('replied_at')),
    cnt(base().whereIn('reply_category', POSITIVE_CATEGORIES)),
    cnt(base().where((w) => w.where('status', 'meeting_booked').orWhere('reply_category', 'meeting'))),
    cnt(msgBase().where({ status: 'sent' })),
    cnt(msgBase().whereNotNull('bounce_type')),
    msgBase().whereNotNull('opened_at').countDistinct({ n: 'campaign_lead_id' }).first().then((r) => Number(r.n)),
    msgBase().whereNotNull('clicked_at').countDistinct({ n: 'campaign_lead_id' }).first().then((r) => Number(r.n)),
    cnt(base().where({ status: 'unsubscribed' })),
    base().groupBy('status').select('status').count({ n: '*' }),
  ]);
  const statuses = statusRows.map((r) => ({ status: r.status, n: Number(r.n) })).sort((a, b) => b.n - a.n);
  const funnel = [
    { label: 'Enrolled', n: enrolled },
    { label: 'Contacted', n: contacted },
    { label: 'Opened', n: opened },
    { label: 'Clicked', n: clicked },
    { label: 'Replied', n: replied },
    { label: 'Interested', n: interested },
    { label: 'Meeting', n: meetings },
  ];
  const active = statuses.filter((s) => !ENROLLMENT_FINAL.includes(s.status)).reduce((a, s) => a + s.n, 0);
  return { enrolled, contacted, replied, interested, meetings, sent, bounced, opened, clicked, unsub, delivered: Math.max(0, sent - bounced), active, statuses, funnel };
}

/** 14-day series [{day, sent, replies, opens}] from daily_stats, falling back to live data. */
async function dailySeries(campaignId, days = 14, tz = 'UTC') {
  const end = DateTime.now().setZone(tz).startOf('day');
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push(end.minus({ days: i }).toISODate());
  const series = new Map(keys.map((k) => [k, { day: k, sent: 0, replies: 0, opens: 0 }]));
  const rolled = await db('daily_stats').where({ campaign_id: campaignId }).whereIn('day', keys)
    .groupBy('day').select('day').sum({ sent: 'sent', replies: 'replies', opens: 'opens' });
  if (rolled.length) {
    for (const r of rolled) {
      const s = series.get(r.day);
      if (s) Object.assign(s, { sent: Number(r.sent) || 0, replies: Number(r.replies) || 0, opens: Number(r.opens) || 0 });
    }
  } else {
    const from = end.minus({ days: days - 1 }).toMillis();
    const dayOf = (ms) => DateTime.fromMillis(Number(ms), { zone: tz }).toISODate();
    const sentRows = await db('outbound_messages').where({ campaign_id: campaignId, kind: 'campaign', status: 'sent' }).where('sent_at', '>=', from).select('sent_at', 'opened_at');
    for (const r of sentRows) {
      const s = series.get(dayOf(r.sent_at));
      if (s) s.sent++;
      if (r.opened_at) { const o = series.get(dayOf(r.opened_at)); if (o) o.opens++; }
    }
    const replyRows = await db('campaign_leads').where({ campaign_id: campaignId }).where('replied_at', '>=', from).select('replied_at');
    for (const r of replyRows) { const s = series.get(dayOf(r.replied_at)); if (s) s.replies++; }
  }
  return [...series.values()];
}

/**
 * Lead counts per node and per condition branch.
 * @returns {{ atNode: Object<number,number>, branch: Object<number,{yes:number,no:number}> }}
 */
async function nodeCounts(campaignId, nodes) {
  const rows = await db('campaign_leads').where({ campaign_id: campaignId }).whereNotNull('current_node_id')
    .groupBy('current_node_id', 'status').select('current_node_id', 'status').count({ n: '*' });
  const atNode = {};
  const anyAt = new Map();
  for (const r of rows) {
    const id = Number(r.current_node_id);
    const n = Number(r.n);
    anyAt.set(id, (anyAt.get(id) || 0) + n);
    if (!ENROLLMENT_FINAL.includes(r.status)) atNode[id] = (atNode[id] || 0) + n;
  }
  const graph = buildGraph(nodes);
  const branch = {};
  const sum = (set) => [...set].reduce((a, id) => a + (anyAt.get(id) || 0), 0);
  for (const n of nodes) {
    if (n.type !== 'condition') continue;
    branch[n.id] = { yes: sum(subtreeIds(graph, n.yes_node_id)), no: sum(subtreeIds(graph, n.no_node_id)) };
  }
  return { atNode, branch };
}

/** Two-proportion z-test p-value (two-sided). */
function twoProportionP(x1, n1, x2, n2) {
  if (!n1 || !n2) return 1;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (!se) return 1;
  const z = Math.abs(x1 / n1 - x2 / n2) / se;
  // Abramowitz-Stegun approximation of the normal CDF
  const t = 1 / (1 + 0.2316419 * z);
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const tail = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return Math.min(1, 2 * tail);
}

/**
 * Stats per variant for a set of email node ids.
 * @returns {Object<number, {sent,delivered,opens,clicks,replies,positive,bounced,unsub}>} keyed by variant id
 */
async function variantStats(nodeIds) {
  const out = {};
  if (!nodeIds.length) return out;
  const rows = await db('outbound_messages as om').whereIn('om.node_id', nodeIds).where('om.kind', 'campaign').where('om.status', 'sent')
    .leftJoin('campaign_leads as cl', 'cl.id', 'om.campaign_lead_id')
    .groupBy('om.variant_id')
    .select(
      'om.variant_id',
      db.raw('COUNT(*) as sent'),
      db.raw('SUM(CASE WHEN om.bounce_type IS NOT NULL THEN 1 ELSE 0 END) as bounced'),
      db.raw('SUM(CASE WHEN om.opened_at IS NOT NULL THEN 1 ELSE 0 END) as opens'),
      db.raw('SUM(CASE WHEN om.clicked_at IS NOT NULL THEN 1 ELSE 0 END) as clicks'),
      db.raw('SUM(CASE WHEN om.replied_at IS NOT NULL THEN 1 ELSE 0 END) as replies'),
      db.raw(`SUM(CASE WHEN om.replied_at IS NOT NULL AND cl.reply_category IN (${POSITIVE_CATEGORIES.map(() => '?').join(',')}) THEN 1 ELSE 0 END) as positive`, POSITIVE_CATEGORIES),
    );
  for (const r of rows) {
    const sent = Number(r.sent) || 0;
    const bounced = Number(r.bounced) || 0;
    out[Number(r.variant_id)] = {
      sent, bounced, delivered: Math.max(0, sent - bounced), opens: Number(r.opens) || 0, clicks: Number(r.clicks) || 0,
      replies: Number(r.replies) || 0, positive: Number(r.positive) || 0,
    };
  }
  return out;
}

/**
 * Winner indication for a step's variants by reply rate (FR-AB-6).
 * @returns {{ leaderId:number|null, significant:boolean, p:number|null }}
 */
function abVerdict(variants, stats, confidence = 0.9) {
  const ranked = variants.map((v) => {
    const s = stats[v.id] || { delivered: 0, replies: 0 };
    return { id: Number(v.id), n: s.delivered, x: s.replies, rate: s.delivered ? s.replies / s.delivered : 0 };
  }).filter((r) => r.n > 0).sort((a, b) => b.rate - a.rate);
  if (ranked.length < 2) return { leaderId: ranked[0]?.id ?? null, significant: false, p: null };
  const p = twoProportionP(ranked[0].x, ranked[0].n, ranked[1].x, ranked[1].n);
  return { leaderId: ranked[0].rate > ranked[1].rate ? ranked[0].id : null, significant: p <= 1 - confidence, p };
}

// ------------------------------------------------------------------ activity (who opened, clicked, replied, bounced, unsubscribed)
const ACTIVITY_TYPES = ['opened', 'clicked', 'replied', 'bounced', 'unsubscribed'];
const LEAD_COLS = ['l.email', 'l.first_name', 'l.last_name', 'l.company'];

function searchLeads(qb, q) {
  const term = String(q || '').replace(/[%_\\]/g, ' ').trim().toLowerCase().slice(0, 100);
  if (!term) return;
  const like = `%${term}%`;
  qb.where((w) => w.whereRaw('LOWER(l.email) LIKE ?', [like]).orWhereRaw('LOWER(l.company) LIKE ?', [like])
    .orWhereRaw('LOWER(l.first_name) LIKE ?', [like]).orWhereRaw('LOWER(l.last_name) LIKE ?', [like]));
}

function pageOf(total, page, per) {
  const pages = Math.max(1, Math.ceil(total / per));
  return { total, pages, page: Math.min(pages, Math.max(1, parseInt(page, 10) || 1)), perPage: per };
}

/** Map node id -> step number for the campaign's email steps. */
async function stepNumbers(campaignId) {
  const { emailSteps } = require('./sequence');
  const steps = await emailSteps(campaignId);
  return new Map(steps.map((s) => [Number(s.node.id), s.cfg.step_number]));
}

/** Opened / clicked: one row per lead, with counts of human opens/clicks and the steps involved. */
async function engagementRows(campaignId, type, { q, page, perPage }) {
  const col = type === 'opened' ? 'om.opened_at' : 'om.clicked_at';
  const evType = type === 'opened' ? 'open' : 'click';
  const base = db('outbound_messages as om').join('leads as l', 'l.id', 'om.lead_id')
    .leftJoin('campaign_leads as cl', 'cl.id', 'om.campaign_lead_id')
    .where({ 'om.campaign_id': campaignId, 'om.kind': 'campaign' }).whereNotNull(col);
  searchLeads(base, q);
  const total = Number((await base.clone().countDistinct({ n: 'om.campaign_lead_id' }).first()).n);
  const p = pageOf(total, page, perPage);
  const rows = await base.clone()
    .groupBy('om.campaign_lead_id', 'om.lead_id', 'cl.status', ...LEAD_COLS)
    .select('om.campaign_lead_id', 'om.lead_id', 'cl.status', ...LEAD_COLS, db.raw(`MIN(${col}) as first_at`))
    .orderBy('first_at', 'desc').limit(p.perPage).offset((p.page - 1) * p.perPage);
  const ids = rows.map((r) => r.campaign_lead_id).filter(Boolean);
  if (ids.length) {
    const [counts, msgs, steps] = await Promise.all([
      db('events').whereIn('campaign_lead_id', ids).where({ type: evType, classification: 'human' })
        .groupBy('campaign_lead_id').select('campaign_lead_id').count({ n: '*' }).max({ last: 'occurred_at' }),
      db('outbound_messages').whereIn('campaign_lead_id', ids).where({ campaign_id: campaignId, kind: 'campaign' })
        .whereNotNull(col.slice(3)).select('campaign_lead_id', 'node_id'),
      stepNumbers(campaignId),
    ]);
    const urls = type === 'clicked'
      ? await db('events').whereIn('campaign_lead_id', ids).where({ type: 'click', classification: 'human' }).select('campaign_lead_id', 'meta_json')
      : [];
    const byId = new Map(rows.map((r) => [Number(r.campaign_lead_id), Object.assign(r, { count: 0, last_at: null, steps: [], urls: [] })]));
    for (const c of counts) {
      const r = byId.get(Number(c.campaign_lead_id));
      if (r) Object.assign(r, { count: Number(c.n) || 0, last_at: c.last ? Number(c.last) : null });
    }
    for (const m of msgs) {
      const r = byId.get(Number(m.campaign_lead_id));
      const n = steps.get(Number(m.node_id));
      if (r && n && !r.steps.includes(n)) r.steps.push(n);
    }
    for (const u of urls) {
      const r = byId.get(Number(u.campaign_lead_id));
      const url = j(u.meta_json, {}).url;
      if (r && url && !r.urls.includes(url)) r.urls.push(url);
    }
    for (const r of rows) {
      r.steps.sort((a, b) => a - b);
      r.count = Math.max(r.count, 1);
      r.last_at = r.last_at || Number(r.first_at);
    }
  }
  return { ...p, rows };
}

async function repliedRows(campaignId, { q, page, perPage }) {
  const base = db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id')
    .where('cl.campaign_id', campaignId).whereNotNull('cl.replied_at');
  searchLeads(base, q);
  const total = Number((await base.clone().count({ n: '*' }).first()).n);
  const p = pageOf(total, page, perPage);
  const rows = await base.clone()
    .select('cl.id as campaign_lead_id', 'cl.lead_id', 'cl.status', 'cl.reply_category', 'cl.replied_at as at', ...LEAD_COLS)
    .orderBy('cl.replied_at', 'desc').limit(p.perPage).offset((p.page - 1) * p.perPage);
  const ids = rows.map((r) => r.campaign_lead_id);
  if (ids.length) {
    const threads = await db('threads').whereIn('campaign_lead_id', ids).select('id', 'campaign_lead_id').orderBy('id');
    const map = new Map(threads.map((t) => [Number(t.campaign_lead_id), t.id]));
    for (const r of rows) r.thread_id = map.get(Number(r.campaign_lead_id)) || null;
  }
  return { ...p, rows };
}

/** One row per bounced message (the bounce rate is counted per message). */
async function bouncedRows(campaignId, { q, page, perPage }) {
  const base = db('outbound_messages as om').join('leads as l', 'l.id', 'om.lead_id')
    .where({ 'om.campaign_id': campaignId, 'om.kind': 'campaign' }).whereNotNull('om.bounce_type');
  searchLeads(base, q);
  const total = Number((await base.clone().count({ n: '*' }).first()).n);
  const p = pageOf(total, page, perPage);
  const rows = await base.clone()
    .select('om.id', 'om.campaign_lead_id', 'om.lead_id', 'om.to_email', 'om.node_id', 'om.bounce_type', 'om.bounced_at as at', 'om.sent_at', ...LEAD_COLS)
    .orderBy('om.bounced_at', 'desc').orderBy('om.id', 'desc').limit(p.perPage).offset((p.page - 1) * p.perPage);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    const [evs, steps] = await Promise.all([
      db('events').whereIn('outbound_message_id', ids).whereIn('type', ['bounce', 'soft_bounce']).select('outbound_message_id', 'meta_json').orderBy('id'),
      stepNumbers(campaignId),
    ]);
    const meta = new Map(evs.map((e) => [Number(e.outbound_message_id), j(e.meta_json, {})]));
    for (const r of rows) {
      const m = meta.get(Number(r.id)) || {};
      r.step = steps.get(Number(r.node_id)) || null;
      r.dsn_status = m.status || null;
      r.diagnostic = m.diagnostic || null;
    }
  }
  return { ...p, rows };
}

async function unsubscribedRows(campaignId, { q, page, perPage }) {
  const base = db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id')
    .where({ 'cl.campaign_id': campaignId, 'cl.status': 'unsubscribed' });
  searchLeads(base, q);
  const total = Number((await base.clone().count({ n: '*' }).first()).n);
  const p = pageOf(total, page, perPage);
  const rows = await base.clone()
    .select('cl.id as campaign_lead_id', 'cl.lead_id', 'cl.stop_reason', 'cl.completed_at as at', 'cl.steps_sent', ...LEAD_COLS)
    .orderBy('cl.completed_at', 'desc').limit(p.perPage).offset((p.page - 1) * p.perPage);
  const leadIds = rows.map((r) => r.lead_id);
  if (leadIds.length) {
    const evs = await db('events').whereIn('lead_id', leadIds).whereIn('type', ['unsubscribe', 'note'])
      .select('lead_id', 'type', 'campaign_id', 'meta_json').orderBy('id');
    const info = new Map();
    for (const e of evs) {
      const m = j(e.meta_json, {});
      const cur = info.get(Number(e.lead_id)) || {};
      if (e.type === 'unsubscribe') Object.assign(cur, { source: m.source || null, from_campaign_id: e.campaign_id ? Number(e.campaign_id) : null });
      else if (m.unsubscribe_reason) cur.reason = m.unsubscribe_reason;
      info.set(Number(e.lead_id), cur);
    }
    for (const r of rows) {
      const i = info.get(Number(r.lead_id)) || {};
      r.source = r.stop_reason === 'unsubscribe_reply' ? 'reply' : i.source || null;
      r.reason = i.reason || null;
      r.other_campaign = Boolean(i.from_campaign_id && i.from_campaign_id !== Number(campaignId));
    }
  }
  return { ...p, rows };
}

/**
 * Whether opens / clicks can be recorded at all: only HTML steps carry the
 * tracking pixel and rewritten links, and only when tracking is on for the
 * step (or, if the step does not override it, for the campaign).
 */
async function trackingState(campaignId, settings) {
  const { emailSteps } = require('./sequence');
  const steps = await emailSteps(campaignId);
  const html = steps.filter((s) => s.cfg.body_format === 'html');
  return {
    opens: html.some((s) => !!(s.cfg.track_opens ?? settings.track_opens)),
    clicks: html.some((s) => !!(s.cfg.track_clicks ?? settings.track_clicks)),
    htmlSteps: html.length,
  };
}

/**
 * Paginated list of the leads behind one campaign metric.
 * @param {'opened'|'clicked'|'replied'|'bounced'|'unsubscribed'} type
 */
async function activity(campaignId, type, { q = '', page = 1, perPage = 50 } = {}) {
  const opts = { q, page, perPage };
  if (type === 'opened' || type === 'clicked') return engagementRows(campaignId, type, opts);
  if (type === 'replied') return repliedRows(campaignId, opts);
  if (type === 'bounced') return bouncedRows(campaignId, opts);
  if (type === 'unsubscribed') return unsubscribedRows(campaignId, opts);
  throw new Error(`Unknown activity type: ${type}`);
}

/** Engine forecast if available (FR-SCH-11). */
async function forecast(campaignId) {
  try {
    const engine = require('../engine');
    if (typeof engine.forecastCampaign !== 'function') return null;
    return await engine.forecastCampaign(campaignId, { days: 7 });
  } catch {
    return null;
  }
}

module.exports = { listStats, overview, dailySeries, nodeCounts, variantStats, abVerdict, twoProportionP, forecast, activity, trackingState, ACTIVITY_TYPES };
