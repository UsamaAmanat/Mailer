'use strict';
/**
 * Report queries & aggregation helpers shared by the dashboard and /reports.
 * Historical days come from `daily_stats`; today is computed live (FR-RPT-8).
 */
const { db, now } = require('../../db');
const { isAdmin } = require('../../services/access');
const { computeDayRows, dayKeyUTC, DAY, METRICS } = require('./rollup');

const PRESETS = [
  { key: 'today', label: 'Today', days: 1 },
  { key: '7d', label: '7 days', days: 7 },
  { key: '30d', label: '30 days', days: 30 },
  { key: '90d', label: '90 days', days: 90 },
  { key: 'all', label: 'All time', days: null },
  { key: 'custom', label: 'Custom', days: null },
];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve a date range (inclusive UTC day keys).
 * @returns {{preset:string, from:string, to:string, days:number, label:string}}
 */
function resolveRange(preset = '30d', fromQ, toQ) {
  const today = dayKeyUTC(now());
  const p = PRESETS.find((x) => x.key === preset) || PRESETS[2];
  let from;
  let to = today;
  if (p.key === 'custom' && DAY_RE.test(fromQ || '') && DAY_RE.test(toQ || '')) {
    from = fromQ <= toQ ? fromQ : toQ;
    to = fromQ <= toQ ? toQ : fromQ;
    if (to > today) to = today;
  } else if (p.key === 'all' || p.key === 'custom') {
    from = '2000-01-01';
  } else {
    from = dayKeyUTC(Date.parse(`${today}T00:00:00Z`) - (p.days - 1) * DAY);
  }
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
  const label = p.key === 'custom' ? `${from} → ${to}` : p.label;
  return { preset: p.key === 'custom' && from === '2000-01-01' ? 'all' : p.key, from, to, days, label };
}

/** The range immediately before `range` with the same length (for deltas). */
function previousRange(range) {
  const fromMs = Date.parse(`${range.from}T00:00:00Z`);
  return { from: dayKeyUTC(fromMs - range.days * DAY), to: dayKeyUTC(fromMs - DAY), days: range.days };
}

/** Campaign ids the user may see in reports, or null for "all". */
async function allowedCampaignIds(user) {
  if (!user || isAdmin(user) || user.role === 'viewer') return null;
  return (await db('campaigns').where({ owner_user_id: user.id }).pluck('id')).map(Number);
}

/**
 * Load stat rows for a range with optional filters.
 * @param {{from:string,to:string,campaignIds?:number[]|null,campaignId?:number,mailboxId?:number,userId?:number,variantId?:number,nodeId?:number}} f
 */
async function loadStats(f) {
  const today = dayKeyUTC(now());
  const match = (r) => (f.campaignIds == null || f.campaignIds.includes(Number(r.campaign_id)))
    && (!f.campaignId || Number(r.campaign_id) === Number(f.campaignId))
    && (!f.mailboxId || Number(r.mailbox_id) === Number(f.mailboxId))
    && (!f.userId || Number(r.user_id) === Number(f.userId))
    && (!f.variantId || Number(r.variant_id) === Number(f.variantId))
    && (!f.nodeId || Number(r.node_id) === Number(f.nodeId));
  const q = db('daily_stats').where('day', '>=', f.from).andWhere('day', '<=', f.to < today ? f.to : today).andWhere('day', '<', today);
  if (f.campaignIds) q.whereIn('campaign_id', f.campaignIds.length ? f.campaignIds : [-1]);
  if (f.campaignId) q.andWhere('campaign_id', f.campaignId);
  if (f.mailboxId) q.andWhere('mailbox_id', f.mailboxId);
  if (f.userId) q.andWhere('user_id', f.userId);
  if (f.variantId) q.andWhere('variant_id', f.variantId);
  if (f.nodeId) q.andWhere('node_id', f.nodeId);
  const rows = (await q.select('*')).map(normalizeRow);
  if (f.to >= today && f.from <= today) {
    (await computeDayRows(today)).map(normalizeRow).filter(match).forEach((r) => rows.push(r));
  }
  return rows;
}

function normalizeRow(r) {
  const out = { ...r };
  ['campaign_id', 'node_id', 'variant_id', 'mailbox_id', 'user_id', ...METRICS].forEach((k) => { out[k] = Number(r[k]) || 0; });
  return out;
}

function emptyTotals() {
  const t = {};
  METRICS.forEach((m) => { t[m] = 0; });
  t.delivered = 0;
  return t;
}

/** Sum metric rows into totals (adds `delivered`). */
function totals(rows) {
  const t = emptyTotals();
  rows.forEach((r) => METRICS.forEach((m) => { t[m] += Number(r[m]) || 0; }));
  t.delivered = Math.max(0, t.sent - t.bounced);
  return t;
}

/** Group rows by key function -> Map(key -> totals). */
function groupTotals(rows, keyFn) {
  const groups = new Map();
  rows.forEach((r) => {
    const k = keyFn(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  });
  const out = new Map();
  for (const [k, list] of groups) out.set(k, totals(list));
  return out;
}

/** Daily series for charts: { labels, sent:[], replies:[], ... } */
function dailySeries(rows, from, to, metrics = METRICS) {
  const labels = [];
  const idx = new Map();
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY) {
    idx.set(dayKeyUTC(t), labels.length);
    labels.push(dayKeyUTC(t));
  }
  const series = { labels };
  metrics.forEach((m) => { series[m] = new Array(labels.length).fill(0); });
  rows.forEach((r) => {
    const i = idx.get(r.day);
    if (i === undefined) return;
    metrics.forEach((m) => { series[m][i] += Number(r[m]) || 0; });
  });
  return series;
}

/** Normal CDF approximation (Abramowitz & Stegun 7.1.26). */
function normCdf(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/**
 * Two-proportion z-test confidence that rate A > rate B (one-sided).
 * @returns {number} confidence 0..1 (0.5 = no evidence)
 */
function zConfidence(successA, nA, successB, nB) {
  if (!nA || !nB) return 0.5;
  const pA = successA / nA;
  const pB = successB / nB;
  const p = (successA + successB) / (nA + nB);
  const se = Math.sqrt(p * (1 - p) * (1 / nA + 1 / nB));
  if (!se) return pA > pB ? 1 : 0.5;
  return normCdf((pA - pB) / se);
}

/** Live all-time funnel for one campaign (FR-RPT-2). */
async function campaignFunnel(campaignId) {
  const cnt = async (qb) => Number((await qb.count({ n: '*' }).first()).n);
  const cl = () => db('campaign_leads').where({ campaign_id: campaignId });
  const enrolled = await cnt(cl());
  const contacted = await cnt(cl().where((w) => w.whereNotNull('first_sent_at').orWhere('steps_sent', '>', 0)));
  const distinctLeads = async (col) => {
    const r = await db('outbound_messages').where({ campaign_id: campaignId, kind: 'campaign' }).whereNotNull(col)
      .countDistinct({ n: 'campaign_lead_id' }).first();
    return Number(r.n);
  };
  const replied = await cnt(cl().where((w) => w.whereNotNull('replied_at').orWhere('status', 'replied')));
  const interested = await cnt(cl().whereIn('reply_category', ['interested', 'meeting']));
  const meetings = await cnt(cl().where({ status: 'meeting_booked' }));
  return {
    enrolled,
    contacted,
    opened: await distinctLeads('opened_at'),
    clicked: await distinctLeads('clicked_at'),
    replied,
    interested,
    meetings,
  };
}

/** Median of a numeric array (null when empty). */
function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Reply handling time per user (median ms from first inbound reply to first response).
 * Attributed to the thread's assignee, else the campaign owner.
 * @returns {Promise<Map<number, {median:number|null, count:number}>>}
 */
async function replyHandling(fromMs, toMs, campaignIds = null) {
  const q = db('threads as t').leftJoin('campaigns as c', 'c.id', 't.campaign_id')
    .whereNotNull('t.first_replied_at').andWhere('t.first_replied_at', '>=', fromMs).andWhere('t.first_replied_at', '<', toMs)
    .select('t.id', 't.first_replied_at', 't.assigned_user_id', 'c.owner_user_id');
  if (campaignIds) q.whereIn('t.campaign_id', campaignIds.length ? campaignIds : [-1]);
  const threads = await q;
  if (!threads.length) return new Map();
  const firstIn = new Map();
  const ids = threads.map((t) => Number(t.id));
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await db('inbound_messages').whereIn('thread_id', ids.slice(i, i + 500)).whereIn('kind', ['reply', 'unmatched'])
      .groupBy('thread_id').select('thread_id').min({ first: 'received_at' });
    rows.forEach((r) => firstIn.set(Number(r.thread_id), Number(r.first)));
  }
  const perUser = new Map();
  threads.forEach((t) => {
    const uid = Number(t.assigned_user_id || t.owner_user_id) || 0;
    const first = firstIn.get(Number(t.id));
    if (!uid || !first || Number(t.first_replied_at) < first) return;
    if (!perUser.has(uid)) perUser.set(uid, []);
    perUser.get(uid).push(Number(t.first_replied_at) - first);
  });
  const out = new Map();
  for (const [uid, list] of perUser) out.set(uid, { median: median(list), count: list.length });
  return out;
}

/** Human-friendly duration. */
function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = ms / 3600000;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

/** CSV encoding with UTF-8 BOM (Excel-friendly). */
function toCsv(headers, rows) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // CSV injection guard
    return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(',')];
  rows.forEach((r) => lines.push(r.map(esc).join(',')));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

module.exports = {
  PRESETS, resolveRange, previousRange, allowedCampaignIds, loadStats, totals, groupTotals, emptyTotals,
  dailySeries, zConfidence, normCdf, campaignFunnel, replyHandling, median, fmtDuration, toCsv,
};
