'use strict';
/**
 * Enrollment state transitions + event recording. Every module that stops,
 * pauses or resumes a lead MUST go through these functions so that queued
 * messages are cancelled, events are recorded and webhooks fire consistently.
 *
 * Engine contract (see modules/engine): when an enrollment is paused/stopped,
 * its *queued* outbound messages are cancelled. On resume, status -> 'active'
 * and next_run_at = max(now, previous next_run_at); the engine re-creates the
 * message for the current email node if no queued/sending/sent message exists
 * for that (enrollment, node).
 */
const { db, now, js, insertId } = require('../db');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED, ENROLLMENT_FINAL } = require('../lib/constants');
const { addSuppression } = require('./suppression');
const { emitWebhook } = require('./notify');
const { reopenIfCompleted } = require('./enrollment');

/** Insert an event row. Returns id. */
async function recordEvent(ev, trx) {
  return insertId('events', {
    type: ev.type,
    outbound_message_id: ev.outboundMessageId ?? null,
    campaign_lead_id: ev.campaignLeadId ?? null,
    lead_id: ev.leadId ?? null,
    campaign_id: ev.campaignId ?? null,
    node_id: ev.nodeId ?? null,
    variant_id: ev.variantId ?? null,
    mailbox_id: ev.mailboxId ?? null,
    user_id: ev.userId ?? null,
    occurred_at: ev.occurredAt ?? now(),
    ip_hash: ev.ipHash ?? null,
    user_agent: ev.userAgent ?? null,
    classification: ev.classification ?? null,
    meta_json: js(ev.meta ?? null),
    created_at: now(),
  }, trx);
}

async function cancelQueued(enrollmentId) {
  return db('outbound_messages').where({ campaign_lead_id: enrollmentId, status: 'queued' })
    .update({ status: 'cancelled', updated_at: now() });
}

/**
 * Stop an enrollment with a final status.
 * status: completed | replied | bounced | unsubscribed | meeting_booked | stopped
 */
async function stopEnrollment(enrollmentId, status, reason, { meta = null, userId = null, occurredAt = null } = {}) {
  if (!ENROLLMENT_FINAL.includes(status)) throw new Error(`Not a final status: ${status}`);
  const cl = await db('campaign_leads').where({ id: enrollmentId }).first();
  if (!cl || ENROLLMENT_FINAL.includes(cl.status)) return false;
  const t = occurredAt || now();
  await cancelQueued(enrollmentId);
  const patch = {
    status, stop_reason: reason, stop_meta_json: js(meta), next_run_at: null, resume_at: null,
    completed_at: t, updated_at: now(),
  };
  if (status === 'replied' && !cl.replied_at) patch.replied_at = t;
  await db('campaign_leads').where({ id: enrollmentId }).update(patch);
  await recordEvent({
    type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id, mailboxId: cl.mailbox_id,
    userId, occurredAt: t, meta: { from: cl.status, to: status, reason, ...(meta || {}) },
  });
  await emitWebhook('lead.status_changed', { campaign_id: cl.campaign_id, lead_id: cl.lead_id, from: cl.status, to: status, reason });
  return true;
}

/** Stop all live/paused enrollments of a lead (optionally within one campaign). Returns count. */
async function stopLead(leadId, status, reason, { campaignId = null, excludeEnrollmentId = null, meta = null, userId = null } = {}) {
  const q = db('campaign_leads').where({ lead_id: leadId }).whereIn('status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED, 'error']);
  if (campaignId) q.andWhere({ campaign_id: campaignId });
  if (excludeEnrollmentId) q.andWhereNot({ id: excludeEnrollmentId });
  const rows = await q.select('id');
  let n = 0;
  for (const r of rows) if (await stopEnrollment(r.id, status, reason, { meta, userId })) n++;
  return n;
}

/** Pause an enrollment. kind: 'paused_manual' | 'paused_ooo'. */
async function pauseEnrollment(enrollmentId, kind = 'paused_manual', { resumeAt = null, reason = null, userId = null, meta = null } = {}) {
  if (!ENROLLMENT_PAUSED.includes(kind)) throw new Error(`Bad pause kind: ${kind}`);
  const cl = await db('campaign_leads').where({ id: enrollmentId }).first();
  if (!cl || ![...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED, 'error'].includes(cl.status)) return false;
  await cancelQueued(enrollmentId);
  await db('campaign_leads').where({ id: enrollmentId }).update({ status: kind, resume_at: resumeAt, stop_reason: reason, updated_at: now() });
  await recordEvent({
    type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id, mailboxId: cl.mailbox_id,
    userId, meta: { from: cl.status, to: kind, reason, resume_at: resumeAt, ...(meta || {}) },
  });
  return true;
}

/** Resume a paused (or errored) enrollment. */
async function resumeEnrollment(enrollmentId, { userId = null, reason = 'resumed' } = {}) {
  const cl = await db('campaign_leads').where({ id: enrollmentId }).first();
  if (!cl || ![...ENROLLMENT_PAUSED, 'error'].includes(cl.status)) return false;
  const t = now();
  await db('campaign_leads').where({ id: enrollmentId }).update({
    status: cl.current_node_id || cl.steps_sent ? 'active' : 'pending',
    next_run_at: Math.max(t, Number(cl.next_run_at) || 0),
    resume_at: null, stop_reason: null, updated_at: t,
  });
  await recordEvent({
    type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id, mailboxId: cl.mailbox_id,
    userId, meta: { from: cl.status, to: 'active', reason },
  });
  await reopenIfCompleted(cl.campaign_id);
  return true;
}

/**
 * Restart an enrollment (any status) from a given node. Clears stop/reply
 * state so the lead is emailed again; steps already sent are re-sent because
 * the engine only counts messages created after node_entered_at.
 * Reopens the campaign if it was completed.
 */
async function restartEnrollment(enrollmentId, nodeId, { userId = null, reason = 'restart' } = {}) {
  const cl = await db('campaign_leads').where({ id: enrollmentId }).first();
  if (!cl) return false;
  const t = now();
  await cancelQueued(enrollmentId);
  await db('campaign_leads').where({ id: enrollmentId }).update({
    status: cl.steps_sent ? 'active' : 'pending', current_node_id: nodeId, node_entered_at: t, next_run_at: t,
    resume_at: null, stop_reason: null, stop_meta_json: null, completed_at: null, replied_at: null,
    reply_category: null, soft_bounces: 0, updated_at: t,
  });
  await recordEvent({
    type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id, mailboxId: cl.mailbox_id,
    userId, meta: { from: cl.status, to: 'active', reason },
  });
  await reopenIfCompleted(cl.campaign_id);
  return true;
}

/** Mark a lead as meeting booked: stops all its active enrollments (FR-STOP-5). */
async function markMeetingBooked(leadId, { source = 'manual', userId = null, campaignId = null, meta = null } = {}) {
  const n = await stopLead(leadId, 'meeting_booked', `meeting_${source}`, { campaignId, userId, meta });
  await recordEvent({ type: 'meeting', leadId, campaignId, userId, meta: { source, ...(meta || {}) } });
  await emitWebhook('meeting.booked', { lead_id: leadId, campaign_id: campaignId, source });
  return n;
}

/** Unsubscribe a lead everywhere (FR-STOP-4 / FR-UNS-*). */
async function unsubscribeLead(leadId, { source = 'link', outboundMessageId = null, campaignId = null, userId = null, reason = 'unsubscribed' } = {}) {
  const lead = await db('leads').where({ id: leadId }).first();
  if (!lead) return false;
  await addSuppression(lead.email, reason, { source, userId });
  await stopLead(leadId, 'unsubscribed', reason === 'reply_request' ? 'unsubscribe_reply' : 'unsubscribe', { userId });
  await recordEvent({ type: 'unsubscribe', leadId, outboundMessageId, campaignId, userId, meta: { source } });
  return true;
}

module.exports = {
  recordEvent, cancelQueued, stopEnrollment, stopLead, pauseEnrollment, resumeEnrollment, restartEnrollment,
  markMeetingBooked, unsubscribeLead,
};
