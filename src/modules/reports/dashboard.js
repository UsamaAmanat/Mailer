'use strict';
/** Home dashboard (FR-RPT-1). Router mounted at '/', handles only GET '/'. */
const express = require('express');
const { db, now } = require('../../db');
const { CATEGORIES, POSITIVE_CATEGORIES } = require('../../lib/constants');
const { startOfDay } = require('../../lib/schedule');
const { mailboxIdsForUser, scopeCampaigns } = require('../../services/access');
const { getSetting } = require('../../services/settings');
const q = require('./queries');
const { dayKeyUTC, DAY } = require('./rollup');

const router = express.Router();
const RANGES = ['today', '7d', '30d'];

function delta(cur, prev) {
  if (!prev) return cur ? { dir: 'up', text: 'new' } : null;
  const d = ((cur - prev) / prev) * 100;
  if (Math.abs(d) < 0.5) return { dir: 'flat', text: '0%' };
  return { dir: d > 0 ? 'up' : 'down', text: `${d > 0 ? '+' : ''}${d.toFixed(0)}%` };
}

async function onboarding(user) {
  const cnt = async (qb) => Number((await qb.count({ n: '*' }).first()).n);
  const mailboxes = await cnt(db('mailboxes'));
  const leads = await cnt(db('leads'));
  const campaigns = await cnt(scopeCampaigns(db('campaigns'), user));
  const launched = await cnt(scopeCampaigns(db('campaigns'), user).whereNotNull('launched_at'));
  const steps = [
    { done: mailboxes > 0, title: 'Connect a sending mailbox', text: 'Add your DirectAdmin mailbox over SMTP/IMAP.', href: '/mailboxes/new', icon: 'mail-plus' },
    { done: leads > 0, title: 'Import your leads', text: 'Upload a CSV/XLSX or link a Google Sheet.', href: '/imports', icon: 'upload' },
    { done: campaigns > 0, title: 'Create a campaign', text: 'Write your sequence with steps, variants and spintax.', href: '/campaigns/new', icon: 'list-checks' },
    { done: launched > 0, title: 'Launch it', text: 'Pick mailboxes and a schedule, then launch.', href: '/campaigns', icon: 'rocket' },
  ];
  return { steps, complete: steps.every((s) => s.done), doneCount: steps.filter((s) => s.done).length };
}

async function attentionList(user, rows7) {
  const campaigns = await scopeCampaigns(db('campaigns'), user).whereIn('status', ['active', 'paused', 'scheduled', 'completed'])
    .select('id', 'name', 'status', 'completed_at');
  if (!campaigns.length) return [];
  const ids = campaigns.map((c) => Number(c.id));
  const errors = new Map((await db('campaign_leads').whereIn('campaign_id', ids).where({ status: 'error' })
    .groupBy('campaign_id').select('campaign_id').count({ n: '*' })).map((r) => [Number(r.campaign_id), Number(r.n)]));
  const usable = new Map((await db('campaign_mailboxes as cm').join('mailboxes as m', 'm.id', 'cm.mailbox_id')
    .whereIn('cm.campaign_id', ids).whereIn('m.status', ['active', 'warming'])
    .groupBy('cm.campaign_id').select('cm.campaign_id').count({ n: '*' })).map((r) => [Number(r.campaign_id), Number(r.n)]));
  const byCampaign = q.groupTotals(rows7, (r) => r.campaign_id);
  const items = [];
  for (const c of campaigns) {
    const id = Number(c.id);
    const t = byCampaign.get(id);
    const reasons = [];
    if (errors.get(id)) reasons.push({ color: 'red', text: `${errors.get(id)} lead error${errors.get(id) > 1 ? 's' : ''}` });
    if (t && t.sent >= 20 && t.bounced / t.sent > 0.03) reasons.push({ color: 'red', text: `Bounce rate ${((t.bounced / t.sent) * 100).toFixed(1)}%` });
    if (c.status === 'active' && !usable.get(id)) reasons.push({ color: 'amber', text: 'No usable mailbox' });
    if (c.status === 'paused') reasons.push({ color: 'amber', text: 'Paused' });
    if (c.status === 'completed' && Number(c.completed_at) > now() - 7 * DAY) reasons.push({ color: 'teal', text: 'Completed' });
    if (reasons.length) items.push({ ...c, reasons });
  }
  return items.slice(0, 8);
}

async function mailboxHealth(user) {
  const ids = await mailboxIdsForUser(user);
  const mq = db('mailboxes').whereNot({ status: 'disabled' }).orderBy('email').limit(8)
    .select('id', 'email', 'display_name', 'status', 'daily_limit', 'imap_last_sync_at', 'imap_last_error', 'health_score', 'timezone', 'last_error');
  if (ids !== null) mq.whereIn('id', ids.length ? ids : [-1]);
  const boxes = await mq;
  if (!boxes.length) return boxes;
  const sentRows = await db('outbound_messages').whereIn('mailbox_id', boxes.map((b) => b.id)).whereIn('kind', ['campaign', 'manual'])
    .andWhere('sent_at', '>=', now() - 36 * 3600000).select('mailbox_id', 'sent_at');
  return boxes.map((b) => {
    const start = startOfDay(now(), b.timezone);
    const sentToday = sentRows.filter((r) => Number(r.mailbox_id) === Number(b.id) && Number(r.sent_at) >= start).length;
    return { ...b, sentToday };
  });
}

async function inboxSummary(user) {
  const ids = await mailboxIdsForUser(user);
  const scope = (qb) => (ids === null ? qb : qb.whereIn('mailbox_id', ids.length ? ids : [-1]));
  const rows = await scope(db('threads').whereNot({ status: 'archived' }).whereNotNull('category'))
    .groupBy('category', 'status').select('category', 'status').count({ n: '*' });
  const map = new Map();
  rows.forEach((r) => {
    const e = map.get(r.category) || { total: 0, unread: 0 };
    e.total += Number(r.n);
    if (r.status === 'unread') e.unread += Number(r.n);
    map.set(r.category, e);
  });
  const cats = CATEGORIES.filter((c) => !['bounce'].includes(c.key)).map((c) => ({ ...c, ...(map.get(c.key) || { total: 0, unread: 0 }) }));
  const recent = await scope(db('threads').whereIn('category', POSITIVE_CATEGORIES).whereNot({ status: 'archived' }))
    .orderBy('last_inbound_at', 'desc').limit(6)
    .select('id', 'from_name', 'from_email', 'subject', 'snippet', 'category', 'status', 'last_inbound_at');
  return { cats, recent };
}

router.get('/', async (req, res) => {
  const range = RANGES.includes(req.query.range) ? req.query.range : '7d';
  const r = q.resolveRange(range);
  const campaignIds = await q.allowedCampaignIds(req.user);
  const prev = q.previousRange(r);

  const chartDays = range === '30d' ? 30 : 14;
  const chartFrom = dayKeyUTC(Date.parse(`${r.to}T00:00:00Z`) - (chartDays - 1) * DAY);
  const minFrom = [r.from, prev.from, chartFrom].sort()[0];
  const all = await q.loadStats({ from: minFrom, to: r.to, campaignIds });
  const inRange = (row, from, to) => row.day >= from && row.day <= to;

  const cur = q.totals(all.filter((x) => inRange(x, r.from, r.to)));
  const before = q.totals(all.filter((x) => inRange(x, prev.from, prev.to)));
  const last7From = dayKeyUTC(Date.parse(`${r.to}T00:00:00Z`) - 6 * DAY);
  const series = q.dailySeries(all.filter((x) => x.day >= chartFrom), chartFrom, r.to, ['sent', 'replies', 'opens', 'bounced']);

  const [onb, attention, boxes, inbox, sending] = await Promise.all([
    onboarding(req.user),
    attentionList(req.user, all.filter((x) => x.day >= last7From)),
    mailboxHealth(req.user),
    inboxSummary(req.user),
    getSetting('sending'),
  ]);

  const chart = {
    type: 'line',
    data: {
      labels: series.labels.map((d) => d.slice(5)),
      datasets: [
        { label: 'Sent', data: series.sent, colorVar: '--primary' },
        { label: 'Replies', data: series.replies, colorVar: '--teal' },
        { label: 'Opens', data: series.opens, colorVar: '--amber', fill: false, borderDash: [4, 4] },
      ],
    },
  };

  res.page('dashboard/index', {
    title: 'Dashboard',
    charts: true,
    styles: ['/public/css/reports.css'],
    range,
    rangeLabel: r.label,
    cur,
    deltas: { sent: delta(cur.sent, before.sent), replies: delta(cur.replies, before.replies), positive: delta(cur.positive, before.positive) },
    chart,
    hasActivity: series.sent.some((v) => v > 0) || series.replies.some((v) => v > 0),
    onb,
    attention,
    boxes,
    inbox,
    sendingPaused: !!sending.paused,
  });
});

module.exports = router;
