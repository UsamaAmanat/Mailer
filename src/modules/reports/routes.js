'use strict';
/**
 * Reports (FR-RPT-2..9).
 *   GET /reports?tab=campaigns|steps|mailboxes|team|timeline&range=..&from=..&to=..&campaign_id=..&mailbox_id=..&user_id=..&variant_id=..
 *   GET /reports/export.csv?tab=...&<same filters>
 *   GET /reports/campaigns/:id/leads.csv   lead activity export (FR-RPT-9)
 */
const express = require('express');
const { db, j } = require('../../db');
const { isAdmin, canViewCampaign, scopeCampaigns, mailboxIdsForUser } = require('../../services/access');
const { HttpError, idParam } = require('../../web/middleware');
const q = require('./queries');
const { DAY } = require('./rollup');

const router = express.Router();
const TABS = [
  { key: 'campaigns', label: 'Campaigns', icon: 'send' },
  { key: 'steps', label: 'Steps & variants', icon: 'list-checks' },
  { key: 'mailboxes', label: 'Mailboxes', icon: 'mail' },
  { key: 'team', label: 'Team', icon: 'users' },
  { key: 'timeline', label: 'Timeline', icon: 'chart-line' },
];

const DEFINITIONS = [
  ['Sent', 'Messages accepted by your SMTP server.'],
  ['Delivered', 'Sent − hard bounces − final soft bounces.'],
  ['Bounce rate', '(Hard + final soft bounces) ÷ Sent.'],
  ['Open rate', 'Unique messages with ≥1 human open ÷ Delivered (HTML-tracked only). Apple proxy opens are shown separately.'],
  ['Click rate', 'Unique messages with ≥1 human click ÷ Delivered (click-tracked only).'],
  ['Reply rate', 'Leads with ≥1 genuine reply ÷ Leads contacted (auto-replies, OOO and bounces excluded).'],
  ['Positive reply rate', 'Replies categorized Interested or Meeting ÷ Leads contacted.'],
  ['Unsubscribe rate', 'Unsubscribes ÷ Delivered.'],
  ['Meetings', 'Leads with status Meeting booked.'],
];

const posInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

async function readFilters(req) {
  const range = q.resolveRange(req.query.range || '30d', req.query.from, req.query.to);
  const campaignIds = await q.allowedCampaignIds(req.user);
  let campaignId = posInt(req.query.campaign_id);
  if (campaignId && campaignIds && !campaignIds.includes(campaignId)) campaignId = null;
  const mbIds = await mailboxIdsForUser(req.user);
  let mailboxId = posInt(req.query.mailbox_id);
  if (mailboxId && mbIds && !mbIds.includes(mailboxId)) mailboxId = null;
  const userId = isAdmin(req.user) || req.user.role === 'viewer' ? posInt(req.query.user_id) : null;
  const variantId = campaignId ? posInt(req.query.variant_id) : null;
  const tab = TABS.some((t) => t.key === req.query.tab) ? req.query.tab : 'campaigns';
  return { tab, range, campaignIds, campaignId, mailboxId, userId, variantId };
}

function rangeMs(range) {
  return [Date.parse(`${range.from}T00:00:00Z`), Date.parse(`${range.to}T00:00:00Z`) + DAY];
}

function rates(t, contacted) {
  return {
    bounceRate: t.sent ? t.bounced / t.sent : null,
    openRate: t.delivered ? t.opens / t.delivered : null,
    clickRate: t.delivered ? t.clicks / t.delivered : null,
    replyRate: contacted ? t.replies / contacted : (t.delivered ? t.replies / t.delivered : null),
    positiveRate: contacted ? t.positive / contacted : (t.delivered ? t.positive / t.delivered : null),
    unsubRate: t.delivered ? t.unsubscribes / t.delivered : null,
  };
}

const pctStr = (v) => (v === null || v === undefined ? '' : `${(v * 100).toFixed(1)}%`);

// ------------------------------------------------------------------ builders
async function buildCampaigns(f, rows) {
  const groups = q.groupTotals(rows, (r) => r.campaign_id);
  const ids = [...groups.keys()].filter(Boolean);
  if (f.campaignId && !ids.includes(f.campaignId)) ids.push(f.campaignId);
  const campaigns = ids.length ? await db('campaigns').whereIn('id', ids).select('id', 'name', 'status', 'owner_user_id') : [];
  const [fromMs, toMs] = rangeMs(f.range);
  const contactedRows = ids.length ? await db('campaign_leads').whereIn('campaign_id', ids)
    .andWhere('first_sent_at', '>=', fromMs).andWhere('first_sent_at', '<', toMs)
    .groupBy('campaign_id').select('campaign_id').count({ n: '*' }) : [];
  const contacted = new Map(contactedRows.map((r) => [Number(r.campaign_id), Number(r.n)]));
  const list = campaigns.map((c) => {
    const t = groups.get(Number(c.id)) || q.emptyTotals();
    const cont = contacted.get(Number(c.id)) || 0;
    return { ...c, t, contacted: cont, r: rates(t, cont) };
  }).sort((a, b) => b.t.sent - a.t.sent);
  const funnel = f.campaignId ? await q.campaignFunnel(f.campaignId) : null;
  const top = list.slice(0, 10);
  const chart = {
    type: 'bar',
    data: {
      labels: top.map((c) => (c.name.length > 24 ? c.name.slice(0, 23) + '…' : c.name)),
      datasets: [{ label: 'Sent', data: top.map((c) => c.t.sent), colorVar: '--primary' }, { label: 'Replies', data: top.map((c) => c.t.replies), colorVar: '--teal' }],
    },
  };
  return { list, funnel, chart };
}

async function buildSteps(f, rows) {
  const groups = q.groupTotals(rows.filter((r) => r.node_id), (r) => `${r.campaign_id}|${r.node_id}|${r.variant_id}`);
  const nodeIds = [...new Set([...groups.keys()].map((k) => Number(k.split('|')[1])))];
  if (f.campaignId) {
    (await db('sequence_nodes').where({ campaign_id: f.campaignId, type: 'email' }).pluck('id')).forEach((id) => { if (!nodeIds.includes(Number(id))) nodeIds.push(Number(id)); });
  }
  if (!nodeIds.length) return { nodes: [] };
  const nodes = await db('sequence_nodes as n').join('campaigns as c', 'c.id', 'n.campaign_id').whereIn('n.id', nodeIds)
    .select('n.id', 'n.name', 'n.config_json', 'n.campaign_id', 'c.name as campaign_name');
  const variants = await db('step_variants').whereIn('node_id', nodeIds).select('id', 'node_id', 'label', 'subject', 'is_winner', 'is_active', 'weight');
  const out = nodes.map((n) => {
    const cfg = j(n.config_json, {});
    const vs = variants.filter((v) => Number(v.node_id) === Number(n.id)).map((v) => {
      const t = groups.get(`${n.campaign_id}|${n.id}|${v.id}`) || q.emptyTotals();
      return { ...v, t, r: rates(t, 0) };
    });
    const unattributed = groups.get(`${n.campaign_id}|${n.id}|0`);
    if (unattributed && unattributed.sent) vs.push({ id: 0, label: '—', subject: '(no variant)', t: unattributed, r: rates(unattributed, 0) });
    const ranked = vs.filter((v) => v.t.delivered > 0).sort((a, b) => (b.r.replyRate || 0) - (a.r.replyRate || 0));
    let significance = null;
    if (ranked.length >= 2) {
      const [a, b] = ranked;
      significance = { leader: a.id, confidence: q.zConfidence(a.t.replies, a.t.delivered, b.t.replies, b.t.delivered) };
    }
    const total = q.totals(vs.map((v) => v.t));
    return { ...n, step: Number(cfg.step_number) || 0, variants: vs, significance, total: { ...total, r: rates(total, 0) } };
  }).sort((a, b) => (a.campaign_name || '').localeCompare(b.campaign_name || '') || a.step - b.step);
  return { nodes: out };
}

async function buildMailboxes(f, rows) {
  const groups = q.groupTotals(rows, (r) => r.mailbox_id);
  const ids = [...groups.keys()].filter(Boolean);
  const boxes = ids.length ? await db('mailboxes').whereIn('id', ids).select('id', 'email', 'status', 'health_score', 'daily_limit') : [];
  const list = boxes.map((b) => ({ ...b, t: groups.get(Number(b.id)), r: rates(groups.get(Number(b.id)), 0) })).sort((a, b) => b.t.sent - a.t.sent);
  const top = list.slice(0, 12);
  const chart = {
    type: 'bar',
    data: {
      labels: top.map((b) => b.email.split('@')[0]),
      datasets: [
        { label: 'Delivered', data: top.map((b) => b.t.delivered), colorVar: '--primary' },
        { label: 'Bounced', data: top.map((b) => b.t.bounced), colorVar: '--red' },
        { label: 'Replies', data: top.map((b) => b.t.replies), colorVar: '--teal' },
      ],
    },
  };
  return { list, chart };
}

async function buildTeam(f, rows, user) {
  const groups = q.groupTotals(rows, (r) => r.user_id);
  const uq = db('users').select('id', 'name', 'email', 'role', 'is_active').orderBy('name');
  if (!isAdmin(user) && user.role !== 'viewer') uq.where({ id: user.id });
  if (f.userId) uq.where({ id: f.userId });
  const users = await uq;
  const owned = new Map((await db('campaigns').whereNot({ status: 'archived' }).groupBy('owner_user_id').select('owner_user_id').count({ n: '*' }))
    .map((r) => [Number(r.owner_user_id), Number(r.n)]));
  const [fromMs, toMs] = rangeMs(f.range);
  const handling = await q.replyHandling(fromMs, toMs, f.campaignIds);
  const list = users.map((u) => {
    const t = groups.get(Number(u.id)) || q.emptyTotals();
    const hnd = handling.get(Number(u.id)) || { median: null, count: 0 };
    return { ...u, t, r: rates(t, 0), campaigns: owned.get(Number(u.id)) || 0, handling: hnd, handlingText: q.fmtDuration(hnd.median) };
  }).sort((a, b) => b.t.sent - a.t.sent);
  return { list };
}

function buildTimeline(f, rows) {
  let from = f.range.from;
  if (f.range.preset === 'all' || f.range.days > 400) {
    const days = rows.map((r) => r.day).sort();
    from = days[0] || f.range.to;
  }
  const s = q.dailySeries(rows, from, f.range.to, ['sent', 'bounced', 'opens', 'clicks', 'replies', 'positive', 'unsubscribes', 'meetings']);
  const chart = {
    type: 'line',
    data: {
      labels: s.labels,
      datasets: [
        { label: 'Sent', data: s.sent, colorVar: '--primary' },
        { label: 'Opens', data: s.opens, colorVar: '--amber', fill: false },
        { label: 'Clicks', data: s.clicks, colorVar: '--purple', fill: false },
        { label: 'Replies', data: s.replies, colorVar: '--teal' },
        { label: 'Bounced', data: s.bounced, colorVar: '--red', fill: false },
      ],
    },
  };
  const days = s.labels.map((d, i) => ({
    day: d, sent: s.sent[i], bounced: s.bounced[i], opens: s.opens[i], clicks: s.clicks[i], replies: s.replies[i],
    positive: s.positive[i], unsubscribes: s.unsubscribes[i], meetings: s.meetings[i],
  })).reverse();
  return { chart, days };
}

async function buildReport(f, user) {
  const rows = await q.loadStats({
    from: f.range.from, to: f.range.to, campaignIds: f.campaignIds, campaignId: f.campaignId,
    mailboxId: f.mailboxId, userId: f.userId, variantId: f.variantId,
  });
  const totals = q.totals(rows);
  let data;
  if (f.tab === 'steps') data = await buildSteps(f, rows);
  else if (f.tab === 'mailboxes') data = await buildMailboxes(f, rows);
  else if (f.tab === 'team') data = await buildTeam(f, rows, user);
  else if (f.tab === 'timeline') data = buildTimeline(f, rows);
  else data = await buildCampaigns(f, rows);
  return { rows, totals, data };
}

async function filterOptions(req, f) {
  const campaigns = await scopeCampaigns(db('campaigns'), req.user).orderBy('name').select('id', 'name', 'status');
  const mbIds = await mailboxIdsForUser(req.user);
  const mq = db('mailboxes').orderBy('email').select('id', 'email');
  if (mbIds !== null) mq.whereIn('id', mbIds.length ? mbIds : [-1]);
  const users = isAdmin(req.user) || req.user.role === 'viewer' ? await db('users').orderBy('name').select('id', 'name', 'email') : [];
  const variants = f.campaignId ? await db('step_variants as v').join('sequence_nodes as n', 'n.id', 'v.node_id')
    .where('n.campaign_id', f.campaignId).select('v.id', 'v.label', 'n.config_json', 'n.name') : [];
  return {
    campaigns, mailboxes: await mq, users,
    variants: variants.map((v) => ({ id: v.id, label: `Step ${j(v.config_json, {}).step_number || '?'} · ${v.label}` })),
  };
}

// ------------------------------------------------------------------ routes
router.get('/', async (req, res) => {
  const f = await readFilters(req);
  const report = await buildReport(f, req.user);
  const options = await filterOptions(req, f);
  res.page('reports/index', {
    title: 'Reports', charts: true, styles: ['/public/css/reports.css'],
    tabs: TABS, f, report, options, definitions: DEFINITIONS, presets: q.PRESETS, fmtPct: pctStr,
  });
});

router.get('/export.csv', async (req, res) => {
  const f = await readFilters(req);
  const { data } = await buildReport(f, req.user);
  let headers;
  let rows;
  const base = ['Sent', 'Delivered', 'Bounced', 'Bounce rate', 'Opens', 'Proxy opens', 'Open rate', 'Clicks', 'Click rate', 'Replies', 'Reply rate', 'Positive', 'Unsubscribes', 'Meetings'];
  const metricCells = (t, r) => [t.sent, t.delivered, t.bounced, pctStr(r.bounceRate), t.opens, t.opens_proxy, pctStr(r.openRate), t.clicks, pctStr(r.clickRate), t.replies, pctStr(r.replyRate), t.positive, t.unsubscribes, t.meetings];
  if (f.tab === 'steps') {
    headers = ['Campaign', 'Step', 'Variant', 'Subject', 'Winner', ...base];
    rows = [];
    data.nodes.forEach((n) => n.variants.forEach((v) => rows.push([n.campaign_name, n.step, v.label, v.subject || '', v.is_winner ? 'yes' : '', ...metricCells(v.t, v.r)])));
  } else if (f.tab === 'mailboxes') {
    headers = ['Mailbox', 'Status', 'Health score', ...base];
    rows = data.list.map((b) => [b.email, b.status, b.health_score ?? '', ...metricCells(b.t, b.r)]);
  } else if (f.tab === 'team') {
    headers = ['User', 'Email', 'Role', 'Campaigns', 'Median reply handling', 'Handled threads', ...base];
    rows = data.list.map((u) => [u.name, u.email, u.role, u.campaigns, u.handlingText, u.handling.count, ...metricCells(u.t, u.r)]);
  } else if (f.tab === 'timeline') {
    headers = ['Day', 'Sent', 'Bounced', 'Opens', 'Clicks', 'Replies', 'Positive', 'Unsubscribes', 'Meetings'];
    rows = data.days.map((d) => [d.day, d.sent, d.bounced, d.opens, d.clicks, d.replies, d.positive, d.unsubscribes, d.meetings]);
  } else {
    headers = ['Campaign', 'Status', 'Contacted', ...base];
    rows = data.list.map((c) => [c.name, c.status, c.contacted, ...metricCells(c.t, c.r)]);
  }
  const name = `report-${f.tab}-${f.range.from}_${f.range.to}.csv`;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(q.toCsv(headers, rows));
});

router.get('/campaigns/:id/leads.csv', async (req, res) => {
  const id = idParam(req);
  const campaign = await db('campaigns').where({ id }).first();
  if (!campaign || !canViewCampaign(req.user, campaign)) throw new HttpError(404, 'Campaign not found');
  const enrollments = await db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id').leftJoin('mailboxes as m', 'm.id', 'cl.mailbox_id')
    .where('cl.campaign_id', id).orderBy('cl.id')
    .select('cl.id', 'l.email', 'l.first_name', 'l.last_name', 'l.company', 'cl.status', 'cl.reply_category', 'cl.steps_sent',
      'm.email as mailbox', 'cl.enrolled_at', 'cl.first_sent_at', 'cl.last_sent_at', 'cl.replied_at', 'cl.stop_reason');
  const lastEvent = new Map();
  for (let i = 0; i < enrollments.length; i += 500) {
    const ids = enrollments.slice(i, i + 500).map((e) => e.id);
    const rows = await db('events').whereIn('campaign_lead_id', ids).groupBy('campaign_lead_id').select('campaign_lead_id').max({ at: 'occurred_at' });
    for (const r of rows) {
      const ev = await db('events').where({ campaign_lead_id: r.campaign_lead_id, occurred_at: r.at }).first('type');
      lastEvent.set(Number(r.campaign_lead_id), { type: ev ? ev.type : '', at: Number(r.at) });
    }
  }
  const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : '');
  const headers = ['Email', 'First name', 'Last name', 'Company', 'Status', 'Reply category', 'Steps sent', 'Mailbox', 'Enrolled at', 'First sent at', 'Last sent at', 'Replied at', 'Last event', 'Last event at', 'Stop reason'];
  const rows = enrollments.map((e) => {
    const le = lastEvent.get(Number(e.id)) || {};
    return [e.email, e.first_name, e.last_name, e.company, e.status, e.reply_category, e.steps_sent, e.mailbox, iso(e.enrolled_at), iso(e.first_sent_at), iso(e.last_sent_at), iso(e.replied_at), le.type || '', iso(le.at), e.stop_reason];
  });
  const safeName = String(campaign.name).replace(/[^\w.-]+/g, '_').slice(0, 60) || 'campaign';
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${safeName}-leads.csv"`);
  res.send(q.toCsv(headers, rows));
});

module.exports = router;
