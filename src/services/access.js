'use strict';
/**
 * Authorization helpers (FR-AUTH-8).
 *  - admin: everything
 *  - member: own campaigns/imports/leads; mailboxes assigned via mailbox_users
 *  - viewer: read-only access to campaigns and reports
 */
const { db } = require('../db');

const isAdmin = (u) => !!u && u.role === 'admin';
const canWrite = (u) => !!u && u.role !== 'viewer';

/** Restrict a campaigns query to what the user may see. */
function scopeCampaigns(qb, user, alias = 'campaigns') {
  if (!user || isAdmin(user) || user.role === 'viewer') return qb;
  return qb.where(`${alias}.owner_user_id`, user.id);
}

/** May the user view this campaign? */
function canViewCampaign(user, campaign) {
  if (!user || !campaign) return false;
  if (isAdmin(user) || user.role === 'viewer') return true;
  return Number(campaign.owner_user_id) === Number(user.id);
}

/** May the user modify this campaign? */
function canEditCampaign(user, campaign) {
  if (!canWrite(user) || !campaign) return false;
  return isAdmin(user) || Number(campaign.owner_user_id) === Number(user.id);
}

/** Mailbox ids the user may use/see (null = all). */
async function mailboxIdsForUser(user) {
  if (!user) return [];
  if (isAdmin(user) || user.role === 'viewer') return null;
  const rows = await db('mailbox_users').where({ user_id: user.id }).pluck('mailbox_id');
  return rows.map(Number);
}

/** Restrict a query on a table with a mailbox_id column. */
async function scopeByMailbox(qb, user, column = 'mailbox_id') {
  const ids = await mailboxIdsForUser(user);
  if (ids === null) return qb;
  return qb.whereIn(column, ids.length ? ids : [-1]);
}

/** Restrict a leads query: members see leads they own or that are enrolled in their campaigns. */
function scopeLeads(qb, user, alias = 'leads') {
  if (!user || isAdmin(user) || user.role === 'viewer') return qb;
  return qb.where((w) => {
    w.where(`${alias}.owner_user_id`, user.id).orWhereExists(
      db('campaign_leads as clx').join('campaigns as cx', 'cx.id', 'clx.campaign_id')
        .whereRaw(`clx.lead_id = ${alias}.id`).andWhere('cx.owner_user_id', user.id).select(db.raw('1')),
    );
  });
}

module.exports = { isAdmin, canWrite, scopeCampaigns, canViewCampaign, canEditCampaign, mailboxIdsForUser, scopeByMailbox, scopeLeads };
