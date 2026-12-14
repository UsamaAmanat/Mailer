'use strict';
/**
 * Sending limits (FR-SCH-4, FR-SEQ-12, FR-SCH-6/7, FR-WU-1). The strictest
 * applicable limit always wins. All counters are computed from the database so
 * they stay correct across worker runs.
 */
const { db } = require('../../db');
const config = require('../../config');
const { startOfDay } = require('../../lib/schedule');
const { domainOf } = require('../../lib/email');
const { FREE_MAIL_DOMAINS } = require('../../lib/constants');
const { getSetting } = require('../../services/settings');

const DAY = 86400000;
const COUNTED = ['sent', 'sending', 'uncertain'];

async function countRows(qb) {
  const r = await qb.count({ n: '*' }).first();
  return Number(r ? r.n : 0);
}

/** Effective daily limit of a mailbox at time t, applying its ramp-up schedule (FR-WU-1). */
function effectiveDailyLimit(mb, t) {
  const limit = Math.max(0, Number(mb.daily_limit) || 0);
  if (!Number(mb.ramp_enabled)) return limit;
  const since = Number(mb.ramp_started_at || mb.created_at || t);
  const days = Math.max(0, Math.floor((t - since) / DAY));
  const ramp = Number(mb.ramp_start || 0) + Number(mb.ramp_step || 0) * days;
  return Math.max(0, Math.min(limit, ramp));
}

/**
 * Remaining campaign/manual sends today for a mailbox (mailbox limit + domain cap).
 * @returns {Promise<{limit:number, sentToday:number, remaining:number}>}
 */
async function capacityFor(mb, t) {
  const dayStart = startOfDay(t, mb.timezone || config.defaultTimezone);
  const limit = effectiveDailyLimit(mb, t);
  const sentToday = await countRows(db('outbound_messages')
    .where({ mailbox_id: mb.id }).whereIn('kind', ['campaign', 'manual']).whereIn('status', COUNTED)
    .andWhere('sent_at', '>=', dayStart));
  let remaining = limit - sentToday;
  if (mb.domain_id) {
    const dom = await db('domains').where({ id: mb.domain_id }).first();
    const cap = Number(dom && dom.daily_cap) || 0;
    if (cap > 0) {
      const domSent = await countRows(db('outbound_messages as o').join('mailboxes as m', 'm.id', 'o.mailbox_id')
        .where('m.domain_id', mb.domain_id).whereIn('o.kind', ['campaign', 'manual']).whereIn('o.status', COUNTED)
        .andWhere('o.sent_at', '>=', dayStart));
      remaining = Math.min(remaining, cap - domSent);
    }
  }
  return { limit, sentToday, remaining: Math.max(0, remaining) };
}

/** Queued campaign messages already waiting for a mailbox. */
async function queuedFor(mailboxId) {
  return countRows(db('outbound_messages').where({ mailbox_id: mailboxId, status: 'queued', kind: 'campaign' }));
}

/**
 * Global provider caps (CON-4). Counts every outgoing kind (campaign, manual,
 * warmup, placement, test, system): the warm-up and placement modules record
 * each send as an outbound_messages row, so this single count covers them.
 * @returns {Promise<{ok:boolean, hourly:number, daily:number, hourlyCap:number, dailyCap:number}>}
 */
async function globalCapStatus(t) {
  const s = await getSetting('sending');
  const hourlyCap = Number(s.global_hourly_cap) || 0;
  const dailyCap = Number(s.global_daily_cap) || 0;
  const dayStart = startOfDay(t, config.defaultTimezone);
  const sentSince = (since) => countRows(db('outbound_messages').whereIn('status', COUNTED).andWhere('sent_at', '>=', since));
  const hourly = hourlyCap ? await sentSince(t - 3600000) : 0;
  const daily = dailyCap ? await sentSince(dayStart) : 0;
  const ok = (!hourlyCap || hourly < hourlyCap) && (!dailyCap || daily < dailyCap);
  return { ok, hourly, daily, hourlyCap, dailyCap };
}

/**
 * Remaining new leads a campaign may start today (daily_new_leads + campaign ramp).
 * Infinity when unlimited.
 */
async function newLeadCapacity(campaign, settings, t) {
  let cap = Number(settings.daily_new_leads) > 0 ? Number(settings.daily_new_leads) : Infinity;
  if (settings.ramp && settings.ramp.enabled) {
    const since = Number(campaign.launched_at || campaign.created_at || t);
    const days = Math.max(0, Math.floor((t - since) / DAY));
    cap = Math.min(cap, Number(settings.ramp.start || 0) + Number(settings.ramp.step || 0) * days);
  }
  if (cap === Infinity) return Infinity;
  const dayStart = startOfDay(t, settings.timezone);
  const started = await countRows(db('outbound_messages')
    .where({ campaign_id: campaign.id, kind: 'campaign', is_followup: 0 }).whereNot({ status: 'cancelled' })
    .andWhere('created_at', '>=', dayStart));
  return Math.max(0, cap - started);
}

/** Has the per-recipient-domain daily cap (FR-SCH-6) been reached for this address? */
async function recipientDomainCapReached(email, settings, t) {
  const cap = Number(settings.recipient_domain_daily_cap) || 0;
  const domain = domainOf(email);
  if (!cap || !domain || FREE_MAIL_DOMAINS.has(domain)) return false;
  const n = await countRows(db('outbound_messages').where({ kind: 'campaign' }).whereIn('status', COUNTED)
    .andWhere('sent_at', '>=', startOfDay(t, config.defaultTimezone)).andWhere('to_email', 'like', `%@${domain}`));
  return n >= cap;
}

module.exports = { effectiveDailyLimit, capacityFor, queuedFor, globalCapStatus, newLeadCapacity, recipientDomainCapReached };
