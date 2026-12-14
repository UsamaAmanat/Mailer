'use strict';
/**
 * Dispatcher (SRS §4.10): sends due queued campaign messages, one per mailbox
 * per gap, follow-ups first, enforcing every cap, pre-send rechecks
 * (FR-SND-7), idempotent claiming (FR-SND-2) and SMTP result handling
 * (FR-SND-5, §4.12).
 */
const { db, now, js } = require('../../db');
const { randomAlnum } = require('../../lib/crypto');
const { isWithinWindow, nextSendTime, startOfDay } = require('../../lib/schedule');
const { ENROLLMENT_LIVE } = require('../../lib/constants');
const { domainOf } = require('../../lib/email');
const leadState = require('../../services/leadState');
const { isSuppressed, addSuppression } = require('../../services/suppression');
const { renderMessage } = require('../../services/render');
const { classifySmtpError, describeError, buildRaw, appendToSent } = require('../../services/mail');
const { getSetting } = require('../../services/settings');
const { notify } = require('../../services/notify');
const { leadTz } = require('./context');
const { capacityFor, globalCapStatus, recipientDomainCapReached } = require('./caps');
const { assignVariant } = require('./variants');
const { isUsable } = require('./rotation');
const log = require('../../lib/logger')('engine:dispatch');

const DAY = 86400000;
const SOFT_BACKOFF_MS = [15 * 60000, 60 * 60000, 4 * 3600000];
const MAX_SOFT_ATTEMPTS = 3;
const MAILBOX_FAILURE_LIMIT = 3;
const CONNECTION_RETRY_MS = 5 * 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomGapMs(mb) {
  const min = Math.max(0, Number(mb.min_gap_s) || 0);
  const max = Math.max(min, Number(mb.max_gap_s) || 0);
  return Math.round((min + Math.random() * (max - min)) * 1000);
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const k = Math.floor(Math.random() * (i + 1));
    [a[i], a[k]] = [a[k], a[i]];
  }
  return a;
}

/** NFR-R-3: has IMAP not synced recently enough to trust "no reply yet"? */
function imapStale(mb, sending, t) {
  const hours = Number(sending.imap_stale_hours) || 0;
  if (!hours) return false;
  const last = Number(mb.imap_last_sync_at) || 0;
  return !last || t - last > hours * 3600000;
}

async function cancelMessage(msg, reason) {
  await db('outbound_messages').where({ id: msg.id, status: 'queued' }).update({ status: 'cancelled', error: reason, updated_at: now() });
}

async function reschedule(msg, at) {
  await db('outbound_messages').where({ id: msg.id, status: 'queued' }).update({ scheduled_at: at, updated_at: now() });
}

/**
 * FR-VAL-4 policy check; validates unknown addresses on the fly when enabled.
 * @returns {Promise<{ok:boolean, status:string}>}
 */
async function validationAllows(lead, settings) {
  let status = lead.validation_status || 'unknown';
  if (status === 'unknown' && settings.validate_before_send) {
    try {
      const validation = require('../deliverability/validation');
      if (typeof validation.validateEmail === 'function') {
        const r = await validation.validateEmail(lead.email);
        if (r && r.status) {
          status = r.status;
          await db('leads').where({ id: lead.id }).update({
            validation_status: r.status, validation_reason: r.reason ? String(r.reason).slice(0, 191) : null,
            validated_at: now(), updated_at: now(),
          });
        }
      }
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') log.warn({ err: err.message, email: lead.email }, 'validation failed; treating as unknown');
    }
  }
  const policy = settings.validation_policy;
  if (policy === 'valid_only') return { ok: status === 'valid', status };
  if (policy === 'not_invalid') return { ok: status !== 'invalid', status };
  return { ok: status !== 'invalid', status }; // valid_risky: valid, risky and unknown pass
}

function suppressionToStatus(reason) {
  if (reason === 'hard_bounce') return 'bounced';
  if (reason === 'unsubscribed' || reason === 'reply_request') return 'unsubscribed';
  return 'stopped';
}

/**
 * Pre-send checks for one queued message (FR-SND-7).
 * @returns {Promise<null|{campaign, cl, lead, settings, tz}>} null when it must not be sent now
 */
async function prepareSend(msg, mb, ctx, t) {
  const campaign = await ctx.campaign(Number(msg.campaign_id));
  if (!campaign) { await cancelMessage(msg, 'campaign deleted'); return null; }
  if (campaign.status !== 'active') return null;
  const settings = campaign.settings;
  const cl = await db('campaign_leads').where({ id: msg.campaign_lead_id }).first();
  if (!cl || !ENROLLMENT_LIVE.includes(cl.status)) { await cancelMessage(msg, 'enrollment no longer active'); return null; }
  if (settings.stop_on_reply && cl.replied_at) {
    await cancelMessage(msg, 'lead replied');
    await leadState.stopEnrollment(cl.id, 'replied', 'reply_received');
    return null;
  }
  if (!(await isUsable(mb, campaign.id, ctx))) return null;
  const lead = await db('leads').where({ id: msg.lead_id }).first();
  if (!lead) { await cancelMessage(msg, 'lead deleted'); await leadState.stopEnrollment(cl.id, 'stopped', 'lead_deleted'); return null; }

  const tz = leadTz(lead, settings);
  if (!isWithinWindow(t, settings.schedule, tz)) {
    await reschedule(msg, nextSendTime(t, settings.schedule, tz) ?? t + DAY);
    return null;
  }
  const sup = await isSuppressed(lead.email);
  if (sup || lead.global_status !== 'active') {
    await cancelMessage(msg, 'suppressed');
    await leadState.stopEnrollment(cl.id, suppressionToStatus(sup ? sup.reason : lead.global_status === 'bounced' ? 'hard_bounce' : 'manual'), 'suppressed');
    return null;
  }
  const v = await validationAllows(lead, settings);
  if (!v.ok) {
    await cancelMessage(msg, `email ${v.status}`);
    await leadState.stopEnrollment(cl.id, 'stopped', `invalid_email_${v.status}`);
    return null;
  }
  if (await recipientDomainCapReached(lead.email, settings, t)) {
    await reschedule(msg, nextSendTime(startOfDay(t, tz) + DAY, settings.schedule, tz) ?? t + DAY);
    return null;
  }
  return { campaign, cl, lead, settings, tz };
}

/** Mark an enrollment as errored because the message could not be rendered. */
async function failRender(msg, cl, missing) {
  await db('outbound_messages').where({ id: msg.id }).update({
    status: 'cancelled', error: `Missing variables: ${missing.join(', ')}`, claimed_at: null, updated_at: now(),
  });
  await db('campaign_leads').where({ id: cl.id }).whereIn('status', ENROLLMENT_LIVE).update({
    status: 'error', stop_reason: 'missing_variables', stop_meta_json: js({ missing, node_id: msg.node_id }),
    next_run_at: null, updated_at: now(),
  });
  await leadState.recordEvent({
    type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id, nodeId: msg.node_id,
    meta: { from: cl.status, to: 'error', reason: 'missing_variables', missing },
  });
}

/** Render + persist the final content of a claimed message. Returns mail options or null. */
async function buildMail(msg, mb, prep, node, ctx, t) {
  const { cl, lead, settings } = prep;
  let variant = msg.variant_id ? await db('step_variants').where({ id: msg.variant_id }).first() : null;
  if (!variant) variant = await assignVariant(cl, node, await db('step_variants').where({ node_id: node.id }).orderBy('id'));
  const threaded = node.cfg.thread_mode === 'reply' && !!cl.last_message_id && Number(cl.mailbox_id) === Number(mb.id);
  const r = renderMessage({
    lead, mailbox: mb, settings, nodeCfg: node.cfg, variant, nodeId: node.id, msgRef: msg.msg_ref,
    ctx: await ctx.renderContext(mb), previousSubject: threaded ? cl.thread_subject : null, atMs: t,
  });
  const subject = r.subject || (!threaded && cl.thread_subject ? cl.thread_subject : '');
  const missing = [...r.missing];
  if (!subject) missing.push('subject');
  if (!variant || (missing.length && (settings.missing_var_policy === 'skip' || !subject))) {
    await failRender(msg, cl, variant ? missing : ['content']);
    return null;
  }

  const messageId = `<${randomAlnum(20)}.${msg.msg_ref}@${domainOf(mb.email)}>`;
  const inReplyTo = threaded ? cl.last_message_id : null;
  const references = threaded ? (cl.references_text || cl.last_message_id) : null;
  const headers = {};
  if (settings.list_unsubscribe_header) {
    headers['List-Unsubscribe'] = `<mailto:${mb.email}?subject=unsubscribe>, <${r.unsubscribeUrl}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  await db('outbound_messages').where({ id: msg.id }).update({
    variant_id: variant.id, subject, body_html: r.html, body_text: r.text, message_id_header: messageId,
    in_reply_to: inReplyTo, references_text: references, track_opens: r.trackOpens ? 1 : 0,
    track_clicks: r.trackClicks ? 1 : 0, to_email: lead.email, updated_at: now(),
  });
  await db('tracked_links').where({ outbound_message_id: msg.id }).del();
  if (r.links.length) {
    await db('tracked_links').insert(r.links.map((l) => ({ outbound_message_id: msg.id, idx: l.idx, url: l.url })));
  }

  return {
    threaded, subject, messageId, variantId: variant.id,
    mail: {
      from: { name: mb.display_name || '', address: mb.email },
      to: lead.email,
      subject,
      text: r.text,
      html: r.html || undefined,
      messageId,
      inReplyTo: inReplyTo || undefined,
      references: references || undefined,
      replyTo: mb.reply_to || undefined,
      cc: settings.cc || undefined,
      bcc: settings.bcc || undefined,
      headers,
      date: new Date(t),
      xMailer: false,
    },
  };
}

async function onSuccess(msg, mb, prep, node, built, info, t) {
  const { cl } = prep;
  const refs = built.threaded ? `${cl.references_text || cl.last_message_id} ${built.messageId}`.trim() : built.messageId;
  await db.transaction(async (trx) => {
    await trx('outbound_messages').where({ id: msg.id }).update({
      status: 'sent', sent_at: t, attempt: Number(msg.attempt) + 1, error: null,
      smtp_response: info && info.response ? String(info.response).slice(0, 1000) : null, updated_at: now(),
    });
    await trx('mailboxes').where({ id: mb.id }).update({
      consecutive_failures: 0, last_sent_at: t, next_send_at: t + randomGapMs(mb), updated_at: now(),
    });
    const thread = built.threaded
      ? { last_message_id: built.messageId, references_text: refs }
      : { thread_subject: built.subject, thread_message_id: built.messageId, last_message_id: built.messageId, references_text: refs };
    await trx('campaign_leads').where({ id: cl.id }).update({
      ...thread, mailbox_id: mb.id, steps_sent: trx.raw('steps_sent + 1'), last_sent_at: t,
      first_sent_at: cl.first_sent_at || t, updated_at: now(),
    });
    await trx('campaign_leads').where({ id: cl.id }).whereIn('status', ENROLLMENT_LIVE).update({
      current_node_id: node.next_node_id || null, node_entered_at: t, next_run_at: t, status: 'active',
    });
    await leadState.recordEvent({
      type: 'sent', outboundMessageId: msg.id, campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: cl.campaign_id,
      nodeId: node.id, variantId: built.variantId, mailboxId: mb.id, occurredAt: t,
    }, trx);
  });
  if (Number(mb.save_to_sent)) {
    try {
      await appendToSent(mb, await buildRaw(built.mail));
    } catch (err) {
      log.warn({ err: err.message, mailbox: mb.email }, 'append to Sent folder failed (message was sent)');
    }
  }
}

async function onConnectionError(msg, mb, errText, ctx, t) {
  ctx.dropTransport(mb.id);
  await db('outbound_messages').where({ id: msg.id }).update({ status: 'queued', claimed_at: null, error: errText, updated_at: now() });
  const failures = Number(mb.consecutive_failures || 0) + 1;
  const patch = { consecutive_failures: failures, last_error: errText, last_error_at: t, next_send_at: t + CONNECTION_RETRY_MS, updated_at: now() };
  if (failures >= MAILBOX_FAILURE_LIMIT) patch.status = 'error';
  await db('mailboxes').where({ id: mb.id }).update(patch);
  if (patch.status === 'error') {
    log.error({ mailbox: mb.email, errText }, 'mailbox auto-paused after repeated failures');
    await notify({
      admins: true, type: 'mailbox_error', title: `Mailbox ${mb.email} paused after ${failures} failed attempts`,
      body: errText, link: `/mailboxes/${mb.id}`,
    });
  }
}

async function onHardBounce(msg, mb, prep, node, errText, t) {
  const { cl, lead } = prep;
  await db('outbound_messages').where({ id: msg.id }).update({
    status: 'failed', bounce_type: 'hard', bounced_at: t, attempt: Number(msg.attempt) + 1, error: errText, updated_at: now(),
  });
  await db('mailboxes').where({ id: mb.id }).update({ consecutive_failures: 0, next_send_at: t + randomGapMs(mb), updated_at: now() });
  await leadState.recordEvent({
    type: 'bounce', outboundMessageId: msg.id, campaignLeadId: cl.id, leadId: lead.id, campaignId: cl.campaign_id,
    nodeId: node.id, variantId: msg.variant_id, mailboxId: mb.id, occurredAt: t, meta: { stage: 'smtp', response: errText },
  });
  await leadState.stopEnrollment(cl.id, 'bounced', 'hard_bounce', { meta: { response: errText } });
  await addSuppression(lead.email, 'hard_bounce', { source: 'smtp' });
}

async function onSoftBounce(msg, mb, prep, node, errText, t) {
  const { cl, lead, settings } = prep;
  const attempt = Number(msg.attempt) + 1;
  await db('mailboxes').where({ id: mb.id }).update({ consecutive_failures: 0, next_send_at: t + randomGapMs(mb), updated_at: now() });
  if (attempt < MAX_SOFT_ATTEMPTS) {
    await db('outbound_messages').where({ id: msg.id }).update({
      status: 'queued', claimed_at: null, attempt, error: errText, scheduled_at: t + SOFT_BACKOFF_MS[attempt - 1], updated_at: now(),
    });
    return;
  }
  await db('outbound_messages').where({ id: msg.id }).update({
    status: 'failed', bounce_type: 'soft', bounced_at: t, attempt, error: errText, updated_at: now(),
  });
  await leadState.recordEvent({
    type: 'soft_bounce', outboundMessageId: msg.id, campaignLeadId: cl.id, leadId: lead.id, campaignId: cl.campaign_id,
    nodeId: node.id, variantId: msg.variant_id, mailboxId: mb.id, occurredAt: t, meta: { response: errText, attempts: attempt },
  });
  const softBounces = Number(cl.soft_bounces || 0) + 1;
  await db('campaign_leads').where({ id: cl.id }).update({ soft_bounces: softBounces, updated_at: now() });
  if (softBounces >= Number(settings.soft_bounce_limit || 3)) {
    await leadState.stopEnrollment(cl.id, 'bounced', 'soft_bounce_limit', { meta: { response: errText } });
  } else {
    // Skip this step and continue the sequence.
    await db('campaign_leads').where({ id: cl.id }).whereIn('status', ENROLLMENT_LIVE).update({
      current_node_id: node.next_node_id || null, node_entered_at: t, next_run_at: t, status: 'active', updated_at: now(),
    });
  }
}

/**
 * Claim, render and send one message.
 * @returns {Promise<{sent:boolean, smtp:boolean}>} smtp = an SMTP attempt was made
 */
async function sendMessage(msg, mb, prep, ctx) {
  const t = now();
  const claimed = await db('outbound_messages').where({ id: msg.id, status: 'queued' })
    .update({ status: 'sending', claimed_at: t, updated_at: t });
  if (!claimed) return { sent: false, smtp: false };

  const graph = await ctx.graph(prep.campaign.id);
  const node = graph.byId.get(Number(msg.node_id));
  if (!node || node.type !== 'email') {
    await db('outbound_messages').where({ id: msg.id }).update({ status: 'cancelled', error: 'sequence step removed', updated_at: now() });
    await db('campaign_leads').where({ id: prep.cl.id }).whereIn('status', ENROLLMENT_LIVE).update({ next_run_at: t, updated_at: now() });
    return { sent: false, smtp: false };
  }

  let built;
  try {
    built = await buildMail(msg, mb, prep, node, ctx, t);
  } catch (err) {
    log.error({ err, msgId: msg.id }, 'render failed');
    await db('outbound_messages').where({ id: msg.id }).update({ status: 'queued', claimed_at: null, error: `render: ${err.message}`, scheduled_at: t + 15 * 60000, updated_at: now() });
    return { sent: false, smtp: false };
  }
  if (!built) return { sent: false, smtp: false };

  let info;
  try {
    info = await ctx.transport(mb).sendMail(built.mail);
  } catch (err) {
    const errText = describeError(err);
    const kind = classifySmtpError(err);
    log.warn({ mailbox: mb.email, to: prep.lead.email, kind, errText }, 'send failed');
    if (kind === 'hard') await onHardBounce(msg, mb, prep, node, errText, t);
    else if (kind === 'soft') await onSoftBounce(msg, mb, prep, node, errText, t);
    else await onConnectionError(msg, mb, errText, ctx, t);
    return { sent: false, smtp: true };
  }
  await onSuccess(msg, mb, prep, node, built, info, t);
  log.info({ mailbox: mb.email, to: prep.lead.email, msgRef: msg.msg_ref }, 'sent');
  return { sent: true, smtp: true };
}

/**
 * Try to send one due message from a mailbox.
 * @returns {Promise<{attempted:boolean, sent:boolean, reason?:string}>}
 */
async function dispatchMailbox(mb, ctx, sending) {
  const t = now();
  const cap = await capacityFor(mb, t);
  if (cap.remaining <= 0) return { attempted: false, sent: false, reason: 'mailbox_cap' };
  const stale = imapStale(mb, sending, t);
  const candidates = await db('outbound_messages')
    .where({ mailbox_id: mb.id, status: 'queued', kind: 'campaign' }).andWhere('scheduled_at', '<=', t)
    .orderBy('is_followup', 'desc').orderBy('scheduled_at').orderBy('id').limit(25);
  for (const msg of candidates) {
    if (stale && Number(msg.is_followup)) continue;
    const prep = await prepareSend(msg, mb, ctx, t);
    if (!prep) continue;
    const r = await sendMessage(msg, mb, prep, ctx);
    if (r.smtp) return { attempted: true, sent: r.sent };
  }
  return { attempted: false, sent: false, reason: 'nothing_sendable' };
}

/** Earliest future time a mailbox gap or scheduled message becomes due (or null). */
async function nextWakeup(t) {
  const gap = await db('mailboxes as m').where('m.status', 'active').andWhere('m.next_send_at', '>', t)
    .whereExists(db('outbound_messages as o').whereRaw('o.mailbox_id = m.id').andWhere('o.status', 'queued')
      .andWhere('o.kind', 'campaign').andWhere('o.scheduled_at', '<=', t).select(db.raw('1')))
    .min({ v: 'm.next_send_at' }).first();
  const sched = await db('outbound_messages as o').join('mailboxes as m', 'm.id', 'o.mailbox_id')
    .where('m.status', 'active').andWhere('o.status', 'queued').andWhere('o.kind', 'campaign').andWhere('o.scheduled_at', '>', t)
    .min({ v: 'o.scheduled_at' }).first();
  const vals = [gap && gap.v, sched && sched.v].map(Number).filter((x) => x > 0);
  return vals.length ? Math.min(...vals) : null;
}

/**
 * Dispatch loop until the deadline (FR-SND-1 step 2).
 * @returns {Promise<number>} messages sent
 */
async function runDispatch(ctx, deadline) {
  let sent = 0;
  while (now() < deadline) {
    const sending = await getSetting('sending');
    if (sending.paused) { log.info('sending is paused globally'); break; }
    if (!(await globalCapStatus(now())).ok) { log.info('global send cap reached'); break; }
    const t = now();
    const mailboxes = await db('mailboxes as m').where('m.status', 'active')
      .andWhere((w) => w.whereNull('m.next_send_at').orWhere('m.next_send_at', '<=', t))
      .whereExists(db('outbound_messages as o').whereRaw('o.mailbox_id = m.id').andWhere('o.status', 'queued')
        .andWhere('o.kind', 'campaign').andWhere('o.scheduled_at', '<=', t).select(db.raw('1')))
      .select('m.*');
    if (!mailboxes.length) {
      const wake = await nextWakeup(t);
      if (!wake || wake >= deadline - 1000) break;
      await sleep(Math.max(250, wake - now()));
      continue;
    }
    let progressed = false;
    for (const mb of shuffle(mailboxes)) {
      if (now() >= deadline) break;
      const r = await dispatchMailbox(mb, ctx, sending);
      if (r.sent) sent++;
      if (r.attempted) {
        progressed = true;
        if (!(await globalCapStatus(now())).ok) return sent;
        if ((await getSetting('sending')).paused) return sent;
      }
    }
    if (!progressed) break;
  }
  return sent;
}

module.exports = {
  runDispatch, dispatchMailbox, sendMessage, prepareSend, validationAllows, imapStale, randomGapMs,
  SOFT_BACKOFF_MS, MAILBOX_FAILURE_LIMIT,
};
