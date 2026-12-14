'use strict';
/**
 * Enrollment advancement (SRS §4.5/§4.6): walks each due enrollment through
 * its sequence graph, executing instant nodes (action/end/field conditions),
 * scheduling waits and event windows, and queueing email messages for the
 * dispatcher. Rendering happens later, at send time (FR-SND-3).
 */
const { db, now, js, insertId } = require('../../db');
const { randomAlnum } = require('../../lib/crypto');
const { nextSendTime, addWait } = require('../../lib/schedule');
const { ENROLLMENT_LIVE } = require('../../lib/constants');
const leadState = require('../../services/leadState');
const { enrollLeads } = require('../../services/enrollment');
const { notify } = require('../../services/notify');
const { leadTz } = require('./context');
const { assignVariant } = require('./variants');
const { evaluateCondition } = require('./conditions');
const { mailboxForEnrollment } = require('./rotation');
const { newLeadCapacity } = require('./caps');
const log = require('../../lib/logger')('engine:sequencer');

const DAY = 86400000;
const MAX_STEPS_PER_RUN = 25;
const BATCH = 300;

async function updateEnrollment(cl, patch) {
  Object.assign(cl, patch);
  await db('campaign_leads').where({ id: cl.id }).whereIn('status', ENROLLMENT_LIVE).update({ ...patch, updated_at: now() });
}

/** Move to a node (sets node_entered_at) and persist. */
async function enterNode(cl, nodeId, t) {
  await updateEnrollment(cl, { current_node_id: nodeId, node_entered_at: t, status: cl.status === 'pending' ? 'pending' : 'active' });
}

async function complete(cl) {
  await leadState.stopEnrollment(cl.id, 'completed', 'sequence_finished');
  return 'completed';
}

/** Remaining new leads the campaign may start this tick (cached + decremented). */
async function takeNewLeadSlot(campaign, ctx) {
  if (!ctx.newLeadBudgets.has(campaign.id)) {
    ctx.newLeadBudgets.set(campaign.id, await newLeadCapacity(campaign, campaign.settings, ctx.t));
  }
  const left = ctx.newLeadBudgets.get(campaign.id);
  if (left <= 0) return false;
  ctx.newLeadBudgets.set(campaign.id, left - 1);
  return true;
}

/** Email node: queue a message (or advance if this step was already sent). */
async function handleEmailNode(cl, node, campaign, lead, ctx) {
  const t = ctx.t;
  // Only messages created since the lead entered this step count, so a step
  // that is restarted (leadState.restartEnrollment) is sent again.
  const existingQ = db('outbound_messages').where({ campaign_lead_id: cl.id, node_id: node.id })
    .whereIn('status', ['queued', 'sending', 'sent', 'uncertain']);
  if (cl.node_entered_at) existingQ.andWhere('created_at', '>=', Number(cl.node_entered_at));
  const existing = await existingQ.orderBy('id', 'desc').first();
  if (existing && existing.status === 'sent') return { advance: node.next_node_id };
  if (existing) {
    await updateEnrollment(cl, { next_run_at: null });
    return { result: 'awaiting_dispatch' };
  }

  const isNew = !Number(cl.steps_sent);
  if (isNew) {
    if (campaign.end_at && t >= Number(campaign.end_at)) {
      await updateEnrollment(cl, { next_run_at: t + 6 * 3600000 });
      return { result: 'campaign_ended' };
    }
    if (!(await takeNewLeadSlot(campaign, ctx))) {
      await updateEnrollment(cl, { next_run_at: t + 30 * 60000 });
      return { result: 'new_lead_cap' };
    }
  }

  const { mailbox, reassigned } = await mailboxForEnrollment(cl, campaign, ctx, { isNew });
  if (!mailbox) {
    if (isNew) ctx.newLeadBudgets.set(campaign.id, (ctx.newLeadBudgets.get(campaign.id) ?? 0) + 1);
    await updateEnrollment(cl, { next_run_at: t + 15 * 60000 });
    return { result: 'no_mailbox' };
  }

  const variants = await db('step_variants').where({ node_id: node.id }).orderBy('id');
  const variant = await assignVariant(cl, node, variants);
  if (!variant) {
    await updateEnrollment(cl, { status: 'error', stop_reason: 'no_content', stop_meta_json: js({ node_id: node.id }), next_run_at: null });
    return { result: 'error' };
  }

  const tz = leadTz(lead, campaign.settings);
  const scheduledAt = nextSendTime(t, campaign.settings.schedule, tz) ?? t + DAY;
  await insertId('outbound_messages', {
    msg_ref: randomAlnum(16), kind: 'campaign', campaign_id: campaign.id, campaign_lead_id: cl.id, lead_id: lead.id,
    node_id: node.id, variant_id: variant.id, mailbox_id: mailbox.id, to_email: lead.email, status: 'queued',
    is_followup: isNew ? 0 : 1, scheduled_at: scheduledAt, attempt: 0, created_at: t, updated_at: t,
  });
  const patch = { status: 'active', next_run_at: null, mailbox_id: mailbox.id };
  if (reassigned) Object.assign(patch, { last_message_id: null, references_text: null });
  await updateEnrollment(cl, patch);
  return { result: 'queued' };
}

/** Wait node: jump to the following node once the delay has elapsed. */
async function handleWaitNode(cl, node, campaign, lead, ctx) {
  const cfg = node.cfg;
  const until = addWait(ctx.t, cfg.amount, cfg.unit, { businessDays: !!cfg.business_days, tz: leadTz(lead, campaign.settings) });
  if (!node.next_node_id || until <= ctx.t) return { advance: node.next_node_id };
  await updateEnrollment(cl, { current_node_id: node.next_node_id, node_entered_at: until, next_run_at: until, status: 'waiting' });
  return { result: 'waiting' };
}

async function handleConditionNode(cl, node, campaign, lead, ctx) {
  const r = await evaluateCondition(cl, lead, node.cfg, ctx.t);
  if (r.branch) return { advance: r.branch === 'yes' ? node.yes_node_id : node.no_node_id };
  await updateEnrollment(cl, { next_run_at: r.waitUntil, status: 'waiting' });
  return { result: 'waiting' };
}

async function handleActionNode(cl, node, campaign, lead) {
  const cfg = node.cfg;
  const value = String(cfg.value || '').trim();
  switch (cfg.kind) {
    case 'add_tag':
      if (value) await db('lead_tags').insert({ lead_id: lead.id, tag: value.slice(0, 64) }).onConflict(['lead_id', 'tag']).ignore();
      break;
    case 'remove_tag':
      if (value) await db('lead_tags').where({ lead_id: lead.id, tag: value }).del();
      break;
    case 'notify':
      await notify({
        userIds: [campaign.owner_user_id], type: 'system',
        title: value || `${lead.email} reached "${node.name || 'a step'}" in ${campaign.name}`,
        link: `/campaigns/${campaign.id}/leads/${cl.id}`,
      });
      break;
    case 'set_status':
      if (value === 'meeting_booked') await leadState.markMeetingBooked(lead.id, { source: 'sequence', campaignId: campaign.id });
      else await leadState.stopEnrollment(cl.id, ['completed', 'stopped'].includes(value) ? value : 'stopped', 'sequence_action');
      return { result: 'stopped' };
    case 'stop':
      await leadState.stopEnrollment(cl.id, 'stopped', 'sequence_action');
      return { result: 'stopped' };
    case 'move_campaign': {
      const target = Number(cfg.campaign_id);
      await leadState.stopEnrollment(cl.id, 'stopped', 'moved_to_campaign', { meta: { target_campaign_id: target } });
      if (target && target !== Number(campaign.id)) await enrollLeads(target, [lead.id], { skipActiveElsewhere: false });
      return { result: 'moved' };
    }
    default:
      log.warn({ nodeId: node.id, kind: cfg.kind }, 'unknown action kind; skipping');
  }
  return { advance: node.next_node_id };
}

const HANDLERS = {
  email: handleEmailNode,
  wait: handleWaitNode,
  condition: handleConditionNode,
  action: handleActionNode,
};

/**
 * Advance one enrollment as far as possible right now.
 * @param {number} enrollmentId
 * @param {import('./context').TickContext} ctx
 * @returns {Promise<string>} outcome label (queued, waiting, completed, ...)
 */
async function processEnrollment(enrollmentId, ctx) {
  const cl = await db('campaign_leads').where({ id: enrollmentId }).first();
  if (!cl || !ENROLLMENT_LIVE.includes(cl.status)) return 'skip';
  const campaign = await ctx.campaign(Number(cl.campaign_id));
  if (!campaign || campaign.status !== 'active') return 'skip';
  const lead = await db('leads').where({ id: cl.lead_id }).first();
  if (!lead) {
    await leadState.stopEnrollment(cl.id, 'stopped', 'lead_deleted');
    return 'stopped';
  }
  // No current node + steps already sent = the last step was sent and the
  // sequence ended. Never fall back to the root, which would re-send step 1.
  if (!cl.current_node_id && Number(cl.steps_sent) > 0) return complete(cl);
  const graph = await ctx.graph(campaign.id);
  let nodeId = cl.current_node_id ? Number(cl.current_node_id) : graph.root && graph.root.id;

  for (let i = 0; i < MAX_STEPS_PER_RUN; i++) {
    const node = nodeId ? graph.byId.get(Number(nodeId)) : null;
    if (!node || node.type === 'end') return complete(cl);
    if (Number(cl.current_node_id) !== node.id) await enterNode(cl, node.id, ctx.t);
    const handler = HANDLERS[node.type];
    if (!handler) return complete(cl);
    const out = await handler(cl, node, campaign, lead, ctx);
    if (out.result) return out.result;
    nodeId = out.advance;
  }
  log.warn({ enrollmentId }, 'step limit reached in one run; will continue next tick');
  await updateEnrollment(cl, { next_run_at: ctx.t + 60000 });
  return 'deferred';
}

/**
 * Advance due enrollments: follow-ups (active/waiting) first, then new (pending) leads.
 * @returns {Promise<number>} enrollments processed
 */
async function advanceEnrollments(ctx, deadline) {
  let processed = 0;
  for (const statuses of [['active', 'waiting'], ['pending']]) {
    const rows = await db('campaign_leads as cl').join('campaigns as c', 'c.id', 'cl.campaign_id')
      .where('c.status', 'active').whereIn('cl.status', statuses)
      .whereNotNull('cl.next_run_at').andWhere('cl.next_run_at', '<=', ctx.t)
      .orderBy('cl.next_run_at').orderBy('cl.id').limit(BATCH).select('cl.id');
    for (const r of rows) {
      if (now() >= deadline) return processed;
      try {
        await processEnrollment(Number(r.id), ctx);
      } catch (err) {
        log.error({ err, enrollmentId: r.id }, 'failed to process enrollment');
        await db('campaign_leads').where({ id: r.id }).update({ next_run_at: ctx.t + 10 * 60000, updated_at: now() });
      }
      processed++;
    }
  }
  return processed;
}

module.exports = { processEnrollment, advanceEnrollments, handleEmailNode, takeNewLeadSlot };
