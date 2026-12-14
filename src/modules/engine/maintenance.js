'use strict';
/**
 * Periodic engine housekeeping (worker "maintain"): OOO resumes, stale send
 * claims, scheduled/finished campaign transitions and A/B winners.
 */
const { db, now } = require('../../db');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED, ENROLLMENT_FINAL } = require('../../lib/constants');
const leadState = require('../../services/leadState');
const { notify } = require('../../services/notify');
const { runAutoWinner } = require('./variants');
const log = require('../../lib/logger')('engine:maintenance');

const STALE_SENDING_MS = 10 * 60000;

/** Resume leads paused by an out-of-office reply whose return date has passed (FR-OOO-4). */
async function resumeOooDue(deadline) {
  const rows = await db('campaign_leads').where({ status: 'paused_ooo' }).whereNotNull('resume_at')
    .andWhere('resume_at', '<=', now()).orderBy('resume_at').limit(500).select('id');
  let n = 0;
  for (const r of rows) {
    if (now() >= deadline) break;
    if (await leadState.resumeEnrollment(r.id, { reason: 'ooo_return_date' })) n++;
  }
  return n;
}

/** Claims stuck in 'sending' (worker died mid-send) become 'uncertain' and are never resent (FR-SND-2). */
async function markStaleSending() {
  const n = await db('outbound_messages').where({ status: 'sending' }).andWhere('claimed_at', '<', now() - STALE_SENDING_MS)
    .update({ status: 'uncertain', error: 'Worker stopped during send; not retried to avoid a duplicate. Review manually.', updated_at: now() });
  if (n) log.warn({ count: n }, 'marked stale sending messages as uncertain');
  return n;
}

/** Scheduled campaigns whose start time has passed become active. */
async function activateScheduledCampaigns() {
  const t = now();
  const rows = await db('campaigns').where({ status: 'scheduled' }).andWhere((w) => w.whereNull('start_at').orWhere('start_at', '<=', t));
  for (const c of rows) {
    await db('campaigns').where({ id: c.id, status: 'scheduled' }).update({ status: 'active', launched_at: c.launched_at || t, updated_at: t });
    log.info({ campaignId: c.id }, 'scheduled campaign activated');
  }
  return rows.length;
}

/** Active campaigns with no remaining live/paused/error enrollments become completed. */
async function completeFinishedCampaigns(deadline) {
  const campaigns = await db('campaigns').where({ status: 'active' }).select('id', 'name', 'owner_user_id');
  let n = 0;
  for (const c of campaigns) {
    if (now() >= deadline) break;
    const counts = await db('campaign_leads').where({ campaign_id: c.id }).select('status').count({ n: '*' }).groupBy('status');
    let open = 0;
    let closed = 0;
    for (const r of counts) {
      if ([...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED, 'error'].includes(r.status)) open += Number(r.n);
      else if (ENROLLMENT_FINAL.includes(r.status)) closed += Number(r.n);
    }
    if (open || !closed) continue;
    const t = now();
    const updated = await db('campaigns').where({ id: c.id, status: 'active' }).update({ status: 'completed', completed_at: t, updated_at: t });
    if (!updated) continue;
    n++;
    await notify({ userIds: [c.owner_user_id], type: 'campaign_completed', title: `Campaign "${c.name}" completed`, body: `All ${closed} leads finished the sequence.`, link: `/campaigns/${c.id}` });
  }
  return n;
}

/**
 * Worker "maintain" engine step.
 * @param {{deadline:number}} opts
 * @returns {Promise<number>} items handled
 */
async function runMaintenance({ deadline = now() + 30000 } = {}) {
  let items = 0;
  items += await markStaleSending();
  items += await activateScheduledCampaigns();
  items += await resumeOooDue(deadline);
  if (now() < deadline) items += await runAutoWinner({ deadline });
  if (now() < deadline) items += await completeFinishedCampaigns(deadline);
  return items;
}

module.exports = { runMaintenance, resumeOooDue, markStaleSending, activateScheduledCampaigns, completeFinishedCampaigns, STALE_SENDING_MS };
