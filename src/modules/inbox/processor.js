'use strict';
/**
 * Processes one parsed inbound message: classify, match to our outbound mail,
 * store, thread, and apply effects (stop / pause / suppress / notify).
 * Idempotent: the (mailbox, folder, uidvalidity, uid) unique key and a
 * Message-ID check guarantee effects run once per message.
 */
const { db, now, js, insertId } = require('../../db');
const log = require('../../lib/logger')('inbox');
const { normalizeEmail, domainOf, baseSubject, isFreeMail } = require('../../lib/email');
const { sanitizeInbound, htmlToText, snippet } = require('../../lib/html');
const { businessDaysAfter, zoneOr } = require('../../lib/schedule');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED, POSITIVE_CATEGORIES } = require('../../lib/constants');
const { campaignSettings } = require('../../services/campaignSettings');
const leadState = require('../../services/leadState');
const { addSuppression } = require('../../services/suppression');
const { notify, emitWebhook } = require('../../services/notify');
const { getSetting } = require('../../services/settings');
const { parseDsn, detectAutoReply, extractReturnDate, stripQuoted, header, fromAddress, bodyText } = require('./classify');
const { DEFAULT_CATEGORY_RULES, classifyReplyText } = require('./rules');

const SIXTY_DAYS = 60 * 86400000;

/** Collect Message-ID tokens from In-Reply-To / References. */
function referencedIds(parsed) {
  const raw = [];
  if (parsed?.inReplyTo) raw.push(String(parsed.inReplyTo));
  const refs = parsed?.references;
  if (Array.isArray(refs)) raw.push(...refs.map(String));
  else if (refs) raw.push(String(refs));
  const ids = new Set();
  for (const r of raw) {
    const found = r.match(/<[^<>\s]+>/g);
    if (found) found.forEach((x) => ids.add(x));
    else r.split(/\s+/).filter(Boolean).forEach((x) => ids.add(`<${x.replace(/^<|>$/g, '')}>`));
  }
  return [...ids];
}

/** Look up our outbound messages by Message-ID (with or without angle brackets). */
async function outboundByMessageIds(ids) {
  if (!ids.length) return null;
  const variants = [...new Set(ids.flatMap((i) => [i, i.replace(/^<|>$/g, '')]))];
  return db('outbound_messages').whereIn('message_id_header', variants).whereNot({ kind: 'warmup' })
    .orderBy('sent_at', 'desc').first();
}

async function enrollmentFor(outbound, lead, mailbox) {
  if (outbound?.campaign_lead_id) return db('campaign_leads').where({ id: outbound.campaign_lead_id }).first();
  if (!lead) return null;
  return db('campaign_leads').where({ lead_id: lead.id, mailbox_id: mailbox.id }).orderBy('enrolled_at', 'desc').first();
}

/**
 * Match an inbound message to a lead / outbound message / enrollment (FR-IN-4).
 * @returns {Promise<{confidence:'high'|'medium'|'low'|null, outbound:object|null, lead:object|null, enrollment:object|null}>}
 */
async function matchMessage({ mailbox, parsed, fromEmail }) {
  const ids = referencedIds(parsed);
  const byRef = await outboundByMessageIds(ids);
  if (byRef) {
    const lead = byRef.lead_id ? await db('leads').where({ id: byRef.lead_id }).first() : null;
    return { confidence: 'high', outbound: byRef, lead, enrollment: await enrollmentFor(byRef, lead, mailbox) };
  }
  const lead = fromEmail ? await db('leads').where({ email: fromEmail }).first() : null;
  if (!lead) return { confidence: null, outbound: null, lead: null, enrollment: null };
  const subj = baseSubject(parsed?.subject || '');
  const recent = await db('outbound_messages')
    .where({ lead_id: lead.id, mailbox_id: mailbox.id, status: 'sent' })
    .whereNot({ kind: 'warmup' })
    .andWhere('sent_at', '>=', now() - SIXTY_DAYS)
    .orderBy('sent_at', 'desc').limit(20);
  const bySubject = subj ? recent.find((o) => baseSubject(o.subject || '') === subj) : null;
  if (bySubject) return { confidence: 'medium', outbound: bySubject, lead, enrollment: await enrollmentFor(bySubject, lead, mailbox) };
  const latest = recent[0] || null;
  return { confidence: 'low', outbound: latest, lead, enrollment: await enrollmentFor(latest, lead, mailbox) };
}

/** Find the outbound message / lead a bounce refers to. */
async function matchBounce(mailbox, dsn) {
  let outbound = dsn.originalMessageId ? await outboundByMessageIds([dsn.originalMessageId]) : null;
  let lead = null;
  if (outbound?.lead_id) lead = await db('leads').where({ id: outbound.lead_id }).first();
  if (!lead && dsn.recipient) lead = await db('leads').where({ email: dsn.recipient }).first();
  if (!outbound && lead) {
    outbound = await db('outbound_messages').where({ lead_id: lead.id, mailbox_id: mailbox.id, status: 'sent' })
      .whereNot({ kind: 'warmup' }).orderBy('sent_at', 'desc').first();
  }
  if (!outbound && dsn.recipient) {
    outbound = await db('outbound_messages').where({ to_email: dsn.recipient, mailbox_id: mailbox.id }).whereNot({ kind: 'warmup' })
      .orderBy('sent_at', 'desc').first();
  }
  const enrollment = outbound?.campaign_lead_id ? await db('campaign_leads').where({ id: outbound.campaign_lead_id }).first() : null;
  return { outbound, lead, enrollment };
}

async function alreadyStored(mailbox, messageId, { folder, uid, uidvalidity }) {
  if (uid) {
    const byUid = await db('inbound_messages').where({ mailbox_id: mailbox.id, folder, uidvalidity: String(uidvalidity), uid }).first('id');
    if (byUid) return true;
  }
  if (messageId) {
    const byId = await db('inbound_messages').where({ mailbox_id: mailbox.id, message_id_header: messageId }).first('id');
    if (byId) return true;
  }
  return false;
}

function headersJson(parsed) {
  const keep = ['from', 'to', 'cc', 'reply-to', 'date', 'subject', 'message-id', 'in-reply-to', 'references', 'auto-submitted',
    'precedence', 'x-autoreply', 'x-autorespond', 'x-failed-recipients', 'authentication-results', 'return-path', 'content-type'];
  const out = {};
  for (const k of keep) {
    const v = header(parsed, k);
    if (v) out[k] = v.slice(0, 2000);
  }
  return out;
}

/** Create or update the thread for (lead, mailbox, campaign). Returns thread id. */
async function upsertThread({ lead, mailbox, enrollment, kind, category, needsReview, parsed, fromEmail, fromName, receivedAt, snippetText }) {
  const campaignId = enrollment?.campaign_id || null;
  const q = db('threads').where({ lead_id: lead.id, mailbox_id: mailbox.id });
  if (campaignId) q.andWhere({ campaign_id: campaignId });
  else q.whereNull('campaign_id');
  const existing = await q.first();
  const genuine = kind === 'reply';
  const t = now();
  if (!existing) {
    return insertId('threads', {
      lead_id: lead.id, mailbox_id: mailbox.id, campaign_id: campaignId, campaign_lead_id: enrollment?.id || null,
      subject: String(parsed.subject || '(no subject)').slice(0, 1000), snippet: snippetText, from_email: fromEmail, from_name: fromName,
      last_message_at: receivedAt, last_inbound_at: receivedAt, category, category_source: 'rule',
      status: genuine ? 'unread' : 'read', needs_review: needsReview ? 1 : 0, message_count: 1, created_at: t, updated_at: t,
    });
  }
  const patch = {
    snippet: snippetText, from_email: fromEmail, from_name: fromName,
    last_message_at: Math.max(Number(existing.last_message_at) || 0, receivedAt),
    last_inbound_at: Math.max(Number(existing.last_inbound_at) || 0, receivedAt),
    message_count: (Number(existing.message_count) || 0) + 1, updated_at: t,
  };
  if (!existing.campaign_lead_id && enrollment?.id) patch.campaign_lead_id = enrollment.id;
  // A genuine reply's category wins over auto-replies; never override a user's choice with an auto-reply.
  const existingIsGenuine = existing.category && !['ooo', 'auto_reply', 'bounce', 'left_company'].includes(existing.category);
  if (genuine) {
    if (existing.category_source !== 'user' || !existingIsGenuine) { patch.category = category; patch.category_source = 'rule'; }
    patch.status = 'unread';
    if (needsReview) patch.needs_review = 1;
  } else if (!existingIsGenuine) {
    patch.category = category;
  }
  if (existing.status === 'archived' && genuine) patch.status = 'unread';
  await db('threads').where({ id: existing.id }).update(patch);
  return Number(existing.id);
}

async function campaignOf(enrollment) {
  if (!enrollment) return null;
  return db('campaigns').where({ id: enrollment.campaign_id }).first();
}

function eventBase(outbound, enrollment, lead, mailbox) {
  return {
    outboundMessageId: outbound?.id || null,
    campaignLeadId: enrollment?.id || outbound?.campaign_lead_id || null,
    leadId: lead?.id || outbound?.lead_id || null,
    campaignId: enrollment?.campaign_id || outbound?.campaign_id || null,
    nodeId: outbound?.node_id || null,
    variantId: outbound?.variant_id || null,
    mailboxId: mailbox.id,
  };
}

const isLive = (e) => e && [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED, 'error'].includes(e.status);

// ------------------------------------------------------------------ effects
async function applyBounceEffects({ dsn, outbound, lead, enrollment, mailbox, receivedAt, inboundId }) {
  const base = eventBase(outbound, enrollment, lead, mailbox);
  if (dsn.type === 'delayed') return;
  if (dsn.type === 'hard') {
    if (outbound && !outbound.bounce_type) await db('outbound_messages').where({ id: outbound.id }).update({ bounce_type: 'hard', bounced_at: receivedAt, updated_at: now() });
    await leadState.recordEvent({ ...base, type: 'bounce', occurredAt: receivedAt, meta: { status: dsn.status, diagnostic: dsn.diagnostic, inbound_id: inboundId } });
    const email = lead?.email || dsn.recipient;
    if (email) await addSuppression(email, 'hard_bounce', { source: `dsn:${mailbox.email}` });
    if (enrollment) await leadState.stopEnrollment(enrollment.id, 'bounced', 'hard_bounce', { meta: { status: dsn.status } });
    if (lead) await leadState.stopLead(lead.id, 'bounced', 'hard_bounce', { meta: { status: dsn.status } });
    return;
  }
  // soft
  if (outbound && !outbound.bounce_type) await db('outbound_messages').where({ id: outbound.id }).update({ bounce_type: 'soft', bounced_at: receivedAt, updated_at: now() });
  await leadState.recordEvent({ ...base, type: 'soft_bounce', occurredAt: receivedAt, meta: { status: dsn.status, diagnostic: dsn.diagnostic, inbound_id: inboundId } });
  if (enrollment) {
    const count = (Number(enrollment.soft_bounces) || 0) + 1;
    await db('campaign_leads').where({ id: enrollment.id }).update({ soft_bounces: count, updated_at: now() });
    const settings = campaignSettings(await campaignOf(enrollment));
    if (count >= (Number(settings.soft_bounce_limit) || 3)) {
      await leadState.stopEnrollment(enrollment.id, 'bounced', 'soft_bounce_limit', { meta: { soft_bounces: count } });
    }
  }
}

async function applyAutoEffects({ kind, outbound, lead, enrollment, mailbox, returnAt, receivedAt, inboundId }) {
  const base = eventBase(outbound, enrollment, lead, mailbox);
  await leadState.recordEvent({ ...base, type: kind === 'ooo' ? 'ooo' : 'auto_reply', occurredAt: receivedAt, meta: { kind, return_at: returnAt, inbound_id: inboundId } });
  if (!isLive(enrollment)) return;
  if (kind === 'left_company') {
    await leadState.stopEnrollment(enrollment.id, 'stopped', 'left_company', { meta: { inbound_id: inboundId } });
    return;
  }
  if (kind !== 'ooo') return;
  const campaign = await campaignOf(enrollment);
  const settings = campaignSettings(campaign);
  if (settings.ooo_action === 'stop') {
    await leadState.stopEnrollment(enrollment.id, 'stopped', 'ooo', { meta: { inbound_id: inboundId } });
  } else if (settings.ooo_action !== 'ignore') {
    const tz = zoneOr(settings.timezone_mode === 'fixed' ? settings.timezone : lead?.timezone, settings.timezone);
    const backDay = returnAt || now() + (Number(settings.ooo_default_days) || 7) * 86400000;
    const resumeAt = businessDaysAfter(backDay, 1, tz);
    await leadState.pauseEnrollment(enrollment.id, 'paused_ooo', { resumeAt, reason: 'ooo', meta: { return_at: returnAt, inbound_id: inboundId } });
  }
}

async function applyReplyEffects({ outbound, lead, enrollment, mailbox, category, confidence, matchConfidence, receivedAt, inboundId, threadId }) {
  const base = eventBase(outbound, enrollment, lead, mailbox);
  const priorReply = enrollment
    ? await db('events').where({ campaign_lead_id: enrollment.id, type: 'reply' }).first('id')
    : await db('events').where({ lead_id: lead.id, type: 'reply' }).first('id');
  await leadState.recordEvent({ ...base, type: 'reply', occurredAt: receivedAt, meta: { category, confidence, match: matchConfidence, first: !priorReply, inbound_id: inboundId } });
  if (outbound && !outbound.replied_at) await db('outbound_messages').where({ id: outbound.id }).update({ replied_at: receivedAt, updated_at: now() });

  if (category === 'unsubscribe') {
    await leadState.unsubscribeLead(lead.id, { source: 'reply', reason: 'reply_request', outboundMessageId: outbound?.id || null, campaignId: enrollment?.campaign_id || null });
  }

  let campaign = null;
  if (enrollment) {
    campaign = await campaignOf(enrollment);
    const patch = { reply_category: category, updated_at: now() };
    if (!enrollment.replied_at) patch.replied_at = receivedAt;
    await db('campaign_leads').where({ id: enrollment.id }).update(patch);
    const settings = campaignSettings(campaign);
    // Low-confidence matches only stop when the lead is in a sequence sent from this mailbox.
    const mayStop = matchConfidence !== 'low' || Number(enrollment.mailbox_id) === Number(mailbox.id);
    if (settings.stop_on_reply && mayStop && isLive(enrollment)) {
      await leadState.stopEnrollment(enrollment.id, 'replied', 'reply', { occurredAt: receivedAt, meta: { category, inbound_id: inboundId } });
    }
    if (settings.stop_company_on_reply && lead && !isFreeMail(lead.email)) await stopCompany(enrollment, lead);
  }

  const payload = { thread_id: threadId, inbound_id: inboundId, lead_id: lead.id, email: lead.email, campaign_id: enrollment?.campaign_id || null, category, confidence };
  await emitWebhook('reply.received', payload);
  if (category !== 'uncategorized') await emitWebhook('reply.categorized', payload);
  if (POSITIVE_CATEGORIES.includes(category)) await notifyPositive({ campaign, threadId, lead, category });
}

async function stopCompany(enrollment, lead) {
  const domain = domainOf(lead.email);
  if (!domain) return;
  const others = await db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id')
    .where('cl.campaign_id', enrollment.campaign_id).andWhere('l.email_domain', domain).andWhereNot('cl.id', enrollment.id)
    .whereIn('cl.status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).select('cl.id');
  for (const o of others) await leadState.stopEnrollment(o.id, 'stopped', 'company_replied', { meta: { replied_lead_id: lead.id } });
}

async function notifyPositive({ campaign, threadId, lead, category }) {
  const thread = await db('threads').where({ id: threadId }).first();
  const userIds = [campaign?.owner_user_id, thread?.assigned_user_id].filter(Boolean);
  const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ') || lead.email;
  await notify({
    userIds,
    admins: !userIds.length,
    type: category === 'meeting' ? 'reply_meeting' : 'reply_interested',
    title: `${category === 'meeting' ? 'Meeting request' : 'Interested reply'} from ${name}`,
    body: thread?.snippet || null,
    link: `/inbox?thread=${threadId}`,
  });
}

// ------------------------------------------------------------------ main entry
/**
 * Process one parsed message for a mailbox.
 * @param {object} mailbox  mailboxes row
 * @param {object} parsed   mailparser simpleParser() result
 * @param {{folder?:string, uid?:number, uidvalidity?:string, rules?:object}} [opts]
 * @returns {Promise<{status:'stored'|'duplicate'|'skipped'|'ignored', kind?:string, category?:string, inboundId?:number, threadId?:number|null, reason?:string}>}
 */
async function processParsedMessage(mailbox, parsed, { folder = 'INBOX', uid = 0, uidvalidity = '', rules = null } = {}) {
  if (header(parsed, 'x-wu-token')) return { status: 'skipped', reason: 'warmup' };
  const messageId = parsed.messageId ? (String(parsed.messageId).startsWith('<') ? String(parsed.messageId) : `<${parsed.messageId}>`) : null;
  if (await alreadyStored(mailbox, messageId, { folder, uid, uidvalidity })) return { status: 'duplicate' };
  const { email: fromEmail, name: fromName } = fromAddress(parsed);
  if (fromEmail && fromEmail === normalizeEmail(mailbox.email)) return { status: 'skipped', reason: 'own_message' };
  // Messages we sent ourselves (e.g. a copy of our campaign email) are never replies.
  if (messageId && (await db('outbound_messages').where({ message_id_header: messageId }).first('id'))) return { status: 'skipped', reason: 'own_outbound' };

  const fullText = bodyText(parsed);
  const replyText = stripQuoted(fullText);
  const receivedAt = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? Math.min(parsed.date.getTime(), now()) : now();

  let kind;
  let match;
  let dsn = null;
  let auto = null;
  let returnAt = null;
  let category;
  let confidence = null;
  let needsReview = false;

  dsn = parseDsn(parsed, { ownEmail: mailbox.email });
  if (dsn.isBounce) {
    kind = 'bounce';
    const b = await matchBounce(mailbox, dsn);
    match = { ...b, confidence: b.outbound ? 'high' : b.lead ? 'medium' : null };
    category = 'bounce';
  } else {
    match = await matchMessage({ mailbox, parsed, fromEmail });
    if (!match.lead) return { status: 'ignored', reason: 'unknown_sender' };
    auto = detectAutoReply(parsed, replyText);
    if (auto.isAuto) {
      kind = auto.kind;
      category = auto.kind === 'ooo' ? 'ooo' : auto.kind === 'left_company' ? 'left_company' : 'auto_reply';
      if (kind === 'ooo') {
        const campaign = await campaignOf(match.enrollment);
        const settings = campaignSettings(campaign);
        const tz = zoneOr(settings.timezone_mode === 'fixed' ? settings.timezone : match.lead.timezone, settings.timezone);
        returnAt = extractReturnDate(`${parsed.subject || ''}\n${replyText || fullText}`, { tz, country: match.lead.country });
      }
    } else {
      kind = 'reply';
      const cfg = rules || (await getSetting('category_rules', DEFAULT_CATEGORY_RULES));
      const c = classifyReplyText(replyText || fullText, cfg);
      category = c.category;
      confidence = c.confidence;
      needsReview = category === 'uncategorized' || match.confidence === 'low';
    }
  }

  const { outbound, lead, enrollment } = match;
  const html = parsed.html ? sanitizeInbound(parsed.html, { allowImages: true }) : null;
  const toAddr = parsed.to?.value?.[0]?.address || '';
  const row = {
    mailbox_id: mailbox.id, thread_id: null, lead_id: lead?.id || null, campaign_lead_id: enrollment?.id || null,
    outbound_message_id: outbound?.id || null, folder, uidvalidity: String(uidvalidity || ''), uid: Number(uid) || 0,
    message_id_header: messageId ? messageId.slice(0, 255) : null,
    in_reply_to: parsed.inReplyTo ? String(parsed.inReplyTo).slice(0, 255) : null,
    references_text: referencedIds(parsed).join(' ') || null,
    from_email: fromEmail ? fromEmail.slice(0, 191) : null, from_name: fromName ? fromName.slice(0, 191) : null,
    to_email: normalizeEmail(toAddr).slice(0, 191) || null,
    subject: parsed.subject ? String(parsed.subject).slice(0, 2000) : null,
    text_body: fullText.slice(0, 500000), reply_text: (replyText || '').slice(0, 100000), html_body: html ? html.slice(0, 2000000) : null,
    headers_json: js(headersJson(parsed)),
    attachments_json: js((parsed.attachments || []).filter((a) => !/^message\/|^text\/rfc822/i.test(a.contentType || '')).map((a) => ({ filename: a.filename || null, contentType: a.contentType, size: a.size }))),
    kind, category, category_confidence: confidence, category_source: 'rule', match_confidence: match.confidence,
    dsn_status: dsn?.isBounce ? dsn.status : null, dsn_recipient: dsn?.isBounce ? dsn.recipient : null,
    dsn_diagnostic: dsn?.isBounce ? (dsn.diagnostic || null) : null, ooo_return_at: returnAt, received_at: receivedAt, created_at: now(),
  };
  let inboundId;
  try {
    inboundId = await insertId('inbound_messages', row);
  } catch (err) {
    if (/unique|duplicate/i.test(err.message)) return { status: 'duplicate' };
    throw err;
  }

  let threadId = null;
  if (lead) {
    const snippetText = snippet(replyText || fullText || (parsed.html ? htmlToText(parsed.html) : ''), 180);
    threadId = await upsertThread({ lead, mailbox, enrollment, kind, category, needsReview, parsed, fromEmail, fromName, receivedAt, snippetText });
    await db('inbound_messages').where({ id: inboundId }).update({ thread_id: threadId });
  }

  try {
    if (kind === 'bounce') await applyBounceEffects({ dsn, outbound, lead, enrollment, mailbox, receivedAt, inboundId });
    else if (kind === 'reply') await applyReplyEffects({ outbound, lead, enrollment, mailbox, category, confidence, matchConfidence: match.confidence, receivedAt, inboundId, threadId });
    else await applyAutoEffects({ kind, outbound, lead, enrollment, mailbox, returnAt, receivedAt, inboundId });
  } catch (err) {
    log.error({ err, inboundId }, 'applying inbound effects failed');
  }
  return { status: 'stored', kind, category, inboundId, threadId, dsnType: dsn?.isBounce ? dsn.type : null, returnAt };
}

module.exports = { processParsedMessage, matchMessage, referencedIds };
