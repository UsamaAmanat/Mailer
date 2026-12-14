'use strict';
/**
 * Enrolling leads into campaigns (FR-SEQ-7, FR-IMP-7/8).
 * New enrollments are 'pending' with next_run_at = now; the engine decides
 * when the first email actually goes out (caps, windows, ramp).
 */
const { db, now } = require('../db');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED } = require('../lib/constants');
const { suppressedSet } = require('./suppression');
const { campaignSettings } = require('./campaignSettings');

/**
 * A completed campaign only stays completed while it has nothing left to do.
 * When leads are added, restarted or resumed it becomes active again, so the
 * engine (which only processes active campaigns) picks them up.
 * Paused, draft, scheduled and archived campaigns are left as they are: the
 * user controls those explicitly.
 * @returns {Promise<boolean>} true when the campaign was reopened
 */
async function reopenIfCompleted(campaignId) {
  const n = await db('campaigns').where({ id: campaignId, status: 'completed' })
    .update({ status: 'active', completed_at: null, updated_at: now() });
  return n > 0;
}

/**
 * Human-readable note on when newly added/restarted leads will be emailed,
 * based on the campaign status. Empty string when they start right away.
 */
function startNote({ status, reopened = false } = {}) {
  if (reopened) return 'The campaign was completed, so it has been reopened to email them.';
  switch (status) {
    case 'draft': return 'The campaign is a draft: they start when you launch it.';
    case 'paused': return 'The campaign is paused: they start when you resume it.';
    case 'scheduled': return 'They start when the campaign start time is reached.';
    case 'archived': return 'The campaign is archived: restore and launch it to email them.';
    default: return '';
  }
}

/**
 * @returns {Promise<{added:number, existing:number, suppressed:number, otherCampaign:number, inactive:number, reopened:boolean, campaignStatus:string, note:string}>}
 */
async function enrollLeads(campaignId, leadIds, { userId = null, skipActiveElsewhere } = {}) {
  const result = { added: 0, existing: 0, suppressed: 0, otherCampaign: 0, inactive: 0, reopened: false, campaignStatus: null, note: '' };
  const ids = [...new Set((leadIds || []).map(Number).filter(Boolean))];
  const campaign = await db('campaigns').where({ id: campaignId }).first();
  if (!campaign) throw new Error('Campaign not found');
  result.campaignStatus = campaign.status;
  if (!ids.length) return result;
  const settings = campaignSettings(campaign);
  const skipOther = skipActiveElsewhere ?? settings.skip_if_in_other_campaign;

  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const leads = await db('leads').whereIn('id', chunk).select('id', 'email', 'global_status');
    const suppressed = await suppressedSet(leads.map((l) => l.email));
    const existing = new Set((await db('campaign_leads').where({ campaign_id: campaignId }).whereIn('lead_id', chunk).pluck('lead_id')).map(Number));
    let busy = new Set();
    if (skipOther) {
      busy = new Set((await db('campaign_leads').whereIn('lead_id', chunk).whereNot({ campaign_id: campaignId })
        .whereIn('status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).pluck('lead_id')).map(Number));
    }
    const t = now();
    const rows = [];
    for (const l of leads) {
      const id = Number(l.id);
      if (existing.has(id)) { result.existing++; continue; }
      if (suppressed.has(l.email)) { result.suppressed++; continue; }
      if (l.global_status !== 'active') { result.inactive++; continue; }
      if (busy.has(id)) { result.otherCampaign++; continue; }
      rows.push({
        campaign_id: campaignId, lead_id: id, status: 'pending', next_run_at: t, enrolled_at: t,
        enrolled_by: userId, created_at: t, updated_at: t,
      });
    }
    if (rows.length) {
      await db('campaign_leads').insert(rows).onConflict(['campaign_id', 'lead_id']).ignore();
      result.added += rows.length;
    }
  }
  if (result.added) {
    result.reopened = await reopenIfCompleted(campaignId);
    if (result.reopened) result.campaignStatus = 'active';
  }
  result.note = result.added ? startNote({ status: result.campaignStatus, reopened: result.reopened }) : '';
  return result;
}

module.exports = { enrollLeads, reopenIfCompleted, startNote };
