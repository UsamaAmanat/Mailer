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
 * @returns {Promise<{added:number, existing:number, suppressed:number, otherCampaign:number, inactive:number}>}
 */
async function enrollLeads(campaignId, leadIds, { userId = null, skipActiveElsewhere } = {}) {
  const result = { added: 0, existing: 0, suppressed: 0, otherCampaign: 0, inactive: 0 };
  const ids = [...new Set((leadIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return result;
  const campaign = await db('campaigns').where({ id: campaignId }).first();
  if (!campaign) throw new Error('Campaign not found');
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
  return result;
}

module.exports = { enrollLeads };
