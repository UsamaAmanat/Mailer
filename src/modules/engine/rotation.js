'use strict';
/**
 * Mailbox rotation (FR-ROT-*): sticky sender per lead, capacity-aware
 * assignment for new leads, and re-homing of messages whose mailbox became
 * unavailable (campaign setting sticky_unavailable: hold | reassign).
 */
const { db, now } = require('../../db');
const { capacityFor, queuedFor } = require('./caps');
const log = require('../../lib/logger')('engine:rotation');

/** Active mailboxes assigned to a campaign (cached per tick). */
async function campaignMailboxes(campaignId, ctx) {
  const key = `mbs:${campaignId}`;
  if (!ctx.misc.has(key)) {
    const rows = await db('mailboxes as m').join('campaign_mailboxes as cm', 'cm.mailbox_id', 'm.id')
      .where('cm.campaign_id', campaignId).andWhere('m.status', 'active').select('m.*');
    ctx.misc.set(key, rows);
  }
  return ctx.misc.get(key);
}

/** Remaining room today for new messages on a mailbox (capacity - already queued), cached per tick. */
async function budgetFor(mb, ctx) {
  if (!ctx.budgets.has(mb.id)) {
    const cap = await capacityFor(mb, ctx.t);
    const queued = await queuedFor(mb.id);
    ctx.budgets.set(mb.id, cap.remaining - queued);
  }
  return ctx.budgets.get(mb.id);
}

function consume(mb, ctx) {
  ctx.budgets.set(mb.id, (ctx.budgets.get(mb.id) ?? 0) - 1);
}

/** Is the mailbox usable for this campaign right now? */
async function isUsable(mb, campaignId, ctx) {
  if (!mb || mb.status !== 'active') return false;
  const list = await campaignMailboxes(campaignId, ctx);
  return list.some((m) => Number(m.id) === Number(mb.id));
}

/**
 * Pick the eligible mailbox with the most remaining capacity (weighted), ties random.
 * @param {boolean} requireBudget  new leads need budget > 0; follow-ups do not
 */
async function pickRotation(campaignId, ctx, { requireBudget = true } = {}) {
  const list = await campaignMailboxes(campaignId, ctx);
  let best = null;
  let bestScore = -Infinity;
  for (const mb of list) {
    const budget = await budgetFor(mb, ctx);
    if (requireBudget && budget <= 0) continue;
    const score = budget * Math.max(1, Number(mb.weight) || 1) + Math.random() * 0.5;
    if (score > bestScore) { best = mb; bestScore = score; }
  }
  if (best) consume(best, ctx);
  return best;
}

/**
 * Mailbox for an enrollment's next message.
 * @returns {Promise<{mailbox:object|null, reassigned:boolean}>}
 */
async function mailboxForEnrollment(cl, campaign, ctx, { isNew }) {
  if (cl.mailbox_id) {
    const mb = await db('mailboxes').where({ id: cl.mailbox_id }).first();
    if (await isUsable(mb, campaign.id, ctx)) { consume(mb, ctx); return { mailbox: mb, reassigned: false }; }
    if (mb && campaign.settings.sticky_unavailable !== 'reassign') return { mailbox: mb, reassigned: false };
    const alt = await pickRotation(campaign.id, ctx, { requireBudget: false });
    return { mailbox: alt, reassigned: !!alt };
  }
  return { mailbox: await pickRotation(campaign.id, ctx, { requireBudget: isNew }), reassigned: false };
}

/**
 * Queued messages whose mailbox is unavailable: with 'reassign' they move to
 * another mailbox and start a new thread (FR-ROT-4). Returns number moved.
 */
async function rehomeOrphans(ctx, limit = 200) {
  const rows = await db('outbound_messages as o')
    .leftJoin('mailboxes as m', 'm.id', 'o.mailbox_id')
    .leftJoin('campaign_mailboxes as cm', function joinCm() {
      this.on('cm.campaign_id', '=', 'o.campaign_id').andOn('cm.mailbox_id', '=', 'o.mailbox_id');
    })
    .where('o.status', 'queued').andWhere('o.kind', 'campaign')
    .andWhere((w) => w.whereNull('m.id').orWhereNot('m.status', 'active').orWhereNull('cm.mailbox_id'))
    .select('o.id', 'o.campaign_id', 'o.campaign_lead_id', 'o.mailbox_id')
    .limit(limit);
  let moved = 0;
  for (const r of rows) {
    const campaign = await ctx.campaign(Number(r.campaign_id));
    if (!campaign || campaign.status !== 'active' || campaign.settings.sticky_unavailable !== 'reassign') continue;
    const alt = await pickRotation(campaign.id, ctx, { requireBudget: false });
    if (!alt || Number(alt.id) === Number(r.mailbox_id)) continue;
    await db('outbound_messages').where({ id: r.id, status: 'queued' }).update({ mailbox_id: alt.id, updated_at: now() });
    await db('campaign_leads').where({ id: r.campaign_lead_id }).update({
      mailbox_id: alt.id, last_message_id: null, references_text: null, updated_at: now(),
    });
    moved++;
  }
  if (moved) log.info({ moved }, 're-homed queued messages to other mailboxes');
  return moved;
}

module.exports = { campaignMailboxes, budgetFor, pickRotation, mailboxForEnrollment, rehomeOrphans, isUsable };
