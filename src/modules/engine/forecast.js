'use strict';
/**
 * Send forecast for a campaign (FR-SCH-11). An estimate: it simulates the
 * next N days using queued follow-ups, waiting enrollments, pending leads,
 * the email-step delays of the main path, mailbox capacity (with ramp-up),
 * the campaign's new-lead cap/ramp and its sending days. Mailboxes shared
 * with other campaigns are assumed to be fully available to this one.
 */
const { DateTime } = require('luxon');
const { db, now } = require('../../db');
const { campaignSettings, nodeConfig } = require('../../services/campaignSettings');
const { zoneOr, durationMs, normalizeSchedule } = require('../../lib/schedule');
const { effectiveDailyLimit, capacityFor } = require('./caps');

const DAY = 86400000;

/** Day offsets of follow-up emails along the main (next/yes) path, relative to the first email. */
function followupOffsets(nodes) {
  const byId = new Map(nodes.map((n) => [Number(n.id), n]));
  const root = nodes.find((n) => Number(n.is_root)) || nodes[0];
  const offsets = [];
  let acc = 0;
  let seenEmail = false;
  const visited = new Set();
  for (let n = root; n && !visited.has(Number(n.id)); ) {
    visited.add(Number(n.id));
    const cfg = nodeConfig(n);
    if (n.type === 'email') {
      if (seenEmail) offsets.push(Math.max(1, Math.round(acc / DAY)));
      seenEmail = true;
    } else if (n.type === 'wait') {
      acc += durationMs(cfg.amount, cfg.unit) * (cfg.business_days && cfg.unit === 'days' ? 7 / 5 : 1);
    } else if (n.type === 'condition') {
      acc += durationMs(cfg.window_amount, cfg.window_unit);
    }
    const next = n.type === 'condition' ? (n.yes_node_id || n.no_node_id) : n.next_node_id;
    n = next ? byId.get(Number(next)) : null;
  }
  return offsets;
}

/**
 * @param {number} campaignId
 * @param {{days?:number}} opts
 * @returns {Promise<Array<{day:string,newLeads:number,followups:number,total:number}>>}
 */
async function forecastCampaign(campaignId, { days = 7 } = {}) {
  const campaign = await db('campaigns').where({ id: campaignId }).first();
  if (!campaign) return [];
  const settings = campaignSettings(campaign);
  const tz = zoneOr(settings.timezone);
  const sched = normalizeSchedule(settings.schedule);
  const t = now();
  const start = DateTime.fromMillis(t, { zone: tz }).startOf('day');
  const dayIndex = (ms) => Math.floor((DateTime.fromMillis(Number(ms), { zone: tz }).startOf('day').toMillis() - start.toMillis()) / DAY);

  const mailboxes = await db('mailboxes as m').join('campaign_mailboxes as cm', 'cm.mailbox_id', 'm.id')
    .where('cm.campaign_id', campaignId).whereIn('m.status', ['active', 'warming']).select('m.*');
  const todayUsed = [];
  for (const mb of mailboxes) todayUsed.push((await capacityFor(mb, t)).sentToday);

  const due = new Array(days).fill(0);
  const add = (idx, n = 1) => { if (idx < days) due[Math.max(0, idx)] += n; };
  const queued = await db('outbound_messages').where({ campaign_id: campaignId, kind: 'campaign', status: 'queued', is_followup: 1 }).select('scheduled_at');
  queued.forEach((m) => add(dayIndex(m.scheduled_at || t)));
  const waiting = await db('campaign_leads').where({ campaign_id: campaignId, status: 'waiting' })
    .andWhere('steps_sent', '>', 0).whereNotNull('next_run_at').select('next_run_at');
  waiting.forEach((w) => add(dayIndex(w.next_run_at)));
  const pendingRow = await db('campaign_leads').where({ campaign_id: campaignId, status: 'pending' }).count({ n: '*' }).first();
  let pending = Number(pendingRow.n);

  const nodes = await db('sequence_nodes').where({ campaign_id: campaignId }).orderBy('position');
  const offsets = followupOffsets(nodes);
  const launched = Number(campaign.launched_at || t);
  const out = [];
  let carry = 0;
  for (let i = 0; i < days; i++) {
    const day = start.plus({ days: i });
    const allowed = sched.days.includes(day.weekday) && !sched.blackout.has(day.toISODate());
    const atMs = day.plus({ hours: 12 }).toMillis();
    let capacity = mailboxes.reduce((s, mb, k) => s + Math.max(0, effectiveDailyLimit(mb, atMs) - (i === 0 ? todayUsed[k] : 0)), 0);
    if (!allowed || campaign.status === 'archived') capacity = 0;

    const fuWanted = due[i] + carry;
    const followups = Math.min(fuWanted, capacity);
    carry = fuWanted - followups;

    let newCap = Number(settings.daily_new_leads) > 0 ? Number(settings.daily_new_leads) : Infinity;
    if (settings.ramp && settings.ramp.enabled) {
      newCap = Math.min(newCap, Number(settings.ramp.start || 0) + Number(settings.ramp.step || 0) * Math.max(0, Math.floor((atMs - launched) / DAY)));
    }
    if (campaign.end_at && atMs > Number(campaign.end_at)) newCap = 0;
    const newLeads = Math.max(0, Math.min(pending, capacity - followups, newCap));
    pending -= newLeads;
    offsets.forEach((off) => add(i + off, newLeads));

    out.push({ day: day.toISODate(), newLeads, followups, total: newLeads + followups });
  }
  return out;
}

module.exports = { forecastCampaign, followupOffsets };
