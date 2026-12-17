'use strict';
/**
 * Unified inbox queries and user actions (FR-UBX-*, FR-CAT-4/5, FR-OOO-5/6).
 */
const { db, now, j, js, insertId } = require('../../db');
const log = require('../../lib/logger')('inbox');
const { CATEGORIES, CATEGORY_MAP } = require('../../lib/constants');
const { randomAlnum } = require('../../lib/crypto');
const { normalizeEmail, isValidEmail, domainOf, findEmails, baseSubject } = require('../../lib/email');
const { render } = require('../../lib/template');
const { resolveTimezone } = require('../../lib/geo');
const { mailboxIdsForUser } = require('../../services/access');
const { createSmtpTransport, buildRaw, appendToSent, describeError } = require('../../services/mail');
const { leadVars } = require('../../services/render');
const leadState = require('../../services/leadState');
const { emitWebhook } = require('../../services/notify');
const { getSetting } = require('../../services/settings');
const { enrollLeads } = require('../../services/enrollment');
const { HttpError } = require('../../web/middleware');
const { DEFAULT_CATEGORY_RULES } = require('./rules');

const PER_PAGE = 30;

/** All categories incl. custom ones from settings. */
async function allCategories() {
  const rules = await getSetting('category_rules', DEFAULT_CATEGORY_RULES);
  const custom = (rules.custom_categories || []).filter((c) => c && c.key && !CATEGORY_MAP[c.key])
    .map((c) => ({ key: c.key, label: c.label || c.key, color: c.color || 'blue' }));
  return [...CATEGORIES, ...custom];
}

function parseDay(s, endOfDay = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) ? t + (endOfDay ? 86400000 - 1 : 0) : null;
}

/** Base query for threads visible to the user, with filters applied. Returns { q } (a bare builder would be executed by await). */
async function threadQuery(user, f = {}) {
  const q = db('threads as t')
    .leftJoin('leads as l', 'l.id', 't.lead_id')
    .leftJoin('mailboxes as m', 'm.id', 't.mailbox_id')
    .leftJoin('campaigns as c', 'c.id', 't.campaign_id');
  const ids = await mailboxIdsForUser(user);
  if (ids !== null) q.whereIn('t.mailbox_id', ids.length ? ids : [-1]);
  const status = f.status || 'inbox';
  if (status === 'unread') q.where('t.status', 'unread');
  else if (status === 'read') q.where('t.status', 'read');
  else if (status === 'archived') q.where('t.status', 'archived');
  else if (status === 'review') q.where('t.needs_review', 1).whereNot('t.status', 'archived');
  else q.whereNot('t.status', 'archived');
  if (f.category) q.where('t.category', f.category);
  else if (status !== 'archived') q.where((w) => w.whereNull('t.category').orWhereNot('t.category', 'bounce'));
  if (f.mailbox) q.where('t.mailbox_id', Number(f.mailbox));
  if (f.campaign) q.where('t.campaign_id', Number(f.campaign));
  if (f.assigned === 'me') q.where('t.assigned_user_id', user.id);
  else if (f.assigned === 'none') q.whereNull('t.assigned_user_id');
  const from = parseDay(f.from);
  const to = parseDay(f.to, true);
  if (from) q.where('t.last_message_at', '>=', from);
  if (to) q.where('t.last_message_at', '<=', to);
  // Portable LIKE: wildcard characters are stripped rather than escaped (no ESCAPE clause on SQLite).
  const term = String(f.q || '').replace(/[%_\\]/g, ' ').trim().slice(0, 100);
  if (term) {
    const like = `%${term}%`;
    q.where((w) => {
      w.where('t.subject', 'like', like).orWhere('t.snippet', 'like', like).orWhere('t.from_email', 'like', like)
        .orWhere('l.email', 'like', like).orWhere('l.first_name', 'like', like).orWhere('l.last_name', 'like', like)
        .orWhere('l.company', 'like', like)
        .orWhereExists(db('inbound_messages as im').whereRaw('im.thread_id = t.id').andWhere('im.text_body', 'like', like).select(db.raw('1')));
    });
  }
  return { q };
}

/** Paginated thread list. */
async function listThreads(user, f = {}) {
  const { q } = await threadQuery(user, f);
  const per = PER_PAGE;
  const countRow = await q.clone().clearSelect().count({ n: '*' }).first();
  const total = Number(countRow?.n || 0);
  const pages = Math.max(1, Math.ceil(total / per));
  const page = Math.min(pages, Math.max(1, parseInt(f.page, 10) || 1));
  const rows = await q.clone()
    .select('t.*', 'l.email as lead_email', 'l.first_name', 'l.last_name', 'l.company', 'm.email as mailbox_email', 'c.name as campaign_name')
    .orderBy('t.last_message_at', 'desc').orderBy('t.id', 'desc')
    .limit(per).offset((page - 1) * per);
  return { rows, total, page, pages, perPage: per };
}

/**
 * Bounce notifications have their own "Bounce" category and are hidden from the
 * normal views (see threadQuery), so they must not be counted there either.
 */
function notBounce(q, col = 'category') {
  return q.where((w) => w.whereNull(col).orWhereNot(col, 'bounce'));
}

/** Sidebar counts: unread per category and per mailbox, review count. */
async function sidebarCounts(user) {
  const ids = await mailboxIdsForUser(user);
  const scope = (q) => (ids === null ? q : q.whereIn('mailbox_id', ids.length ? ids : [-1]));
  const [byCat, byMb, review, unread, all] = await Promise.all([
    scope(db('threads').where({ status: 'unread' })).select('category').count({ n: '*' }).groupBy('category'),
    notBounce(scope(db('threads').where({ status: 'unread' }))).select('mailbox_id').count({ n: '*' }).groupBy('mailbox_id'),
    notBounce(scope(db('threads').where({ needs_review: 1 }).whereNot({ status: 'archived' }))).count({ n: '*' }).first(),
    notBounce(scope(db('threads').where({ status: 'unread' }))).count({ n: '*' }).first(),
    notBounce(scope(db('threads').whereNot({ status: 'archived' }))).count({ n: '*' }).first(),
  ]);
  return {
    category: Object.fromEntries(byCat.map((r) => [r.category || 'uncategorized', Number(r.n)])),
    mailbox: Object.fromEntries(byMb.map((r) => [String(r.mailbox_id), Number(r.n)])),
    review: Number(review?.n || 0),
    unread: Number(unread?.n || 0),
    all: Number(all?.n || 0),
  };
}

/** Filter options (mailboxes, campaigns, users) for the current user. */
async function filterOptions(user) {
  const ids = await mailboxIdsForUser(user);
  const mq = db('mailboxes').whereNot({ status: 'disabled' }).select('id', 'email', 'display_name').orderBy('email');
  if (ids !== null) mq.whereIn('id', ids.length ? ids : [-1]);
  const cq = db('campaigns').whereNot({ status: 'archived' }).select('id', 'name').orderBy('name');
  if (user.role === 'member') cq.where({ owner_user_id: user.id });
  const [mailboxes, campaigns, users] = await Promise.all([mq, cq, db('users').where({ is_active: 1 }).select('id', 'name', 'email').orderBy('name')]);
  return { mailboxes, campaigns, users };
}

/** Load a thread the user may access, or throw 404. */
async function loadThread(user, id) {
  const t = await db('threads').where({ id }).first();
  if (!t) throw new HttpError(404, 'Conversation not found.');
  const ids = await mailboxIdsForUser(user);
  if (ids !== null && !ids.includes(Number(t.mailbox_id))) throw new HttpError(404, 'Conversation not found.');
  return t;
}

/** Load an inbound message the user may access (via its mailbox), or throw 404. */
async function loadInbound(user, id) {
  const m = await db('inbound_messages').where({ id }).first();
  if (!m) throw new HttpError(404, 'Message not found.');
  const ids = await mailboxIdsForUser(user);
  if (ids !== null && !ids.includes(Number(m.mailbox_id))) throw new HttpError(404, 'Message not found.');
  return m;
}

/** Everything needed to render the thread view. */
async function threadDetail(user, threadId) {
  const thread = await loadThread(user, threadId);
  const [lead, mailbox, campaign] = await Promise.all([
    thread.lead_id ? db('leads').where({ id: thread.lead_id }).first() : null,
    db('mailboxes').where({ id: thread.mailbox_id }).first(),
    thread.campaign_id ? db('campaigns').where({ id: thread.campaign_id }).first() : null,
  ]);
  let enrollment = thread.campaign_lead_id ? await db('campaign_leads').where({ id: thread.campaign_lead_id }).first() : null;
  if (!enrollment && lead && thread.campaign_id) enrollment = await db('campaign_leads').where({ lead_id: lead.id, campaign_id: thread.campaign_id }).first();

  const inbound = await db('inbound_messages').where({ thread_id: thread.id }).orderBy('received_at');
  const outQ = db('outbound_messages').where((w) => {
    w.where({ thread_id: thread.id });
    if (enrollment) w.orWhere((x) => x.where({ campaign_lead_id: enrollment.id }).whereIn('status', ['sent']));
  }).whereNot({ kind: 'warmup' });
  const outbound = await outQ.orderBy('sent_at');
  const nodeIds = [...new Set(outbound.map((o) => o.node_id).filter(Boolean))];
  const variantIds = [...new Set(outbound.map((o) => o.variant_id).filter(Boolean))];
  const [nodes, variants, users] = await Promise.all([
    nodeIds.length ? db('sequence_nodes').whereIn('id', nodeIds).select('id', 'config_json', 'name') : [],
    variantIds.length ? db('step_variants').whereIn('id', variantIds).select('id', 'label') : [],
    db('users').where({ is_active: 1 }).select('id', 'name', 'email').orderBy('name'),
  ]);
  const nodeStep = Object.fromEntries(nodes.map((n) => [n.id, j(n.config_json, {}).step_number || null]));
  const variantLabel = Object.fromEntries(variants.map((v) => [v.id, v.label]));
  const userName = Object.fromEntries(users.map((u) => [u.id, u.name || u.email]));

  const messages = [
    ...inbound.map((m) => ({ dir: 'in', id: m.id, at: Number(m.received_at), m })),
    ...outbound.map((o) => ({
      dir: 'out', id: o.id, at: Number(o.sent_at || o.created_at), m: o,
      step: nodeStep[o.node_id] || null, variant: variantLabel[o.variant_id] || null, by: o.user_id ? userName[o.user_id] : null,
    })),
  ].sort((a, b) => a.at - b.at);

  const lastInbound = [...inbound].reverse().find((m) => m.kind !== 'bounce') || inbound[inbound.length - 1] || null;
  const altContacts = [];
  for (const m of inbound) {
    if (m.kind !== 'ooo' && m.kind !== 'left_company' && m.category !== 'wrong_person') continue;
    for (const e of findEmails(m.reply_text || m.text_body)) {
      if (e !== lead?.email && e !== m.from_email && e !== mailbox?.email && !altContacts.includes(e)) altContacts.push(e);
    }
  }
  const [notes, tags, events, snippets, categories] = await Promise.all([
    db('notes as n').leftJoin('users as u', 'u.id', 'n.user_id').where('n.thread_id', thread.id)
      .select('n.*', 'u.name as user_name', 'u.email as user_email').orderBy('n.created_at'),
    lead ? db('lead_tags').where({ lead_id: lead.id }).pluck('tag') : [],
    lead ? db('events').where({ lead_id: lead.id }).whereNotIn('type', ['open']).orderBy('occurred_at', 'desc').limit(15) : [],
    db('templates').where({ kind: 'snippet' }).andWhere((w) => w.where({ user_id: user.id }).orWhere({ is_shared: 1 })).orderBy('name').select('id', 'name'),
    allCategories(),
  ]);
  const existingLeads = altContacts.length ? await db('leads').whereIn('email', altContacts).pluck('email') : [];
  return {
    thread, lead, mailbox, campaign, enrollment, messages, lastInbound, notes, tags, events, users, snippets, categories,
    altContacts: altContacts.map((e) => ({ email: e, exists: existingLeads.includes(e) })),
    custom: lead ? j(lead.custom_json, {}) : {},
  };
}

async function markRead(user, id) {
  await loadThread(user, id);
  await db('threads').where({ id }).whereNot({ status: 'archived' }).update({ status: 'read', updated_at: now() });
}

/** Set thread status: read | unread | archived. */
async function setStatus(user, id, status) {
  await loadThread(user, id);
  if (!['read', 'unread', 'archived'].includes(status)) throw new HttpError(422, 'Invalid status.');
  const patch = { status, updated_at: now() };
  if (status === 'archived') patch.needs_review = 0;
  await db('threads').where({ id }).update(patch);
}

async function bulkStatus(user, ids, status) {
  let n = 0;
  for (const id of ids) {
    try { await setStatus(user, id, status); n++; } catch { /* skip inaccessible */ }
  }
  return n;
}

/**
 * Re-categorize a thread (FR-CAT-4). Applies side effects:
 *   unsubscribe -> suppress + stop; meeting is NOT auto-applied (needs confirmation button).
 */
async function setCategory(user, id, category) {
  const thread = await loadThread(user, id);
  const cats = await allCategories();
  if (!cats.some((c) => c.key === category)) throw new HttpError(422, 'Unknown category.');
  const t = now();
  await db('threads').where({ id }).update({ category, category_source: 'user', needs_review: 0, updated_at: t });
  const last = await db('inbound_messages').where({ thread_id: id }).whereIn('kind', ['reply', 'unmatched']).orderBy('received_at', 'desc').first()
    || await db('inbound_messages').where({ thread_id: id }).orderBy('received_at', 'desc').first();
  if (last) await db('inbound_messages').where({ id: last.id }).update({ category, category_source: 'user' });
  if (thread.campaign_lead_id) await db('campaign_leads').where({ id: thread.campaign_lead_id }).update({ reply_category: category, updated_at: t });
  await leadState.recordEvent({
    type: 'status', leadId: thread.lead_id, campaignId: thread.campaign_id, campaignLeadId: thread.campaign_lead_id,
    mailboxId: thread.mailbox_id, userId: user.id, meta: { recategorized: true, from: thread.category, to: category, thread_id: id },
  });
  if (category === 'unsubscribe' && thread.lead_id) {
    await leadState.unsubscribeLead(thread.lead_id, { source: 'reply', reason: 'reply_request', userId: user.id, campaignId: thread.campaign_id });
  }
  await emitWebhook('reply.categorized', { thread_id: id, lead_id: thread.lead_id, campaign_id: thread.campaign_id, category, source: 'user' });
}

async function assign(user, id, assigneeId) {
  await loadThread(user, id);
  const uid = Number(assigneeId) || null;
  if (uid && !(await db('users').where({ id: uid, is_active: 1 }).first('id'))) throw new HttpError(422, 'Unknown user.');
  await db('threads').where({ id }).update({ assigned_user_id: uid, updated_at: now() });
}

/** Lead-level actions from the thread: pause | resume | stop | meeting. */
async function leadAction(user, id, action) {
  const thread = await loadThread(user, id);
  if (!thread.lead_id) throw new HttpError(422, 'This conversation has no lead.');
  const enrollmentId = thread.campaign_lead_id;
  switch (action) {
    case 'pause':
      if (!enrollmentId) throw new HttpError(422, 'Lead is not in a campaign.');
      return leadState.pauseEnrollment(enrollmentId, 'paused_manual', { reason: 'manual', userId: user.id });
    case 'resume':
      if (!enrollmentId) throw new HttpError(422, 'Lead is not in a campaign.');
      return leadState.resumeEnrollment(enrollmentId, { userId: user.id });
    case 'stop':
      if (!enrollmentId) throw new HttpError(422, 'Lead is not in a campaign.');
      return leadState.stopEnrollment(enrollmentId, 'stopped', 'manual', { userId: user.id });
    case 'meeting':
      await leadState.markMeetingBooked(thread.lead_id, { source: 'inbox', userId: user.id, campaignId: null, meta: { thread_id: id } });
      await db('threads').where({ id }).update({ category: 'meeting', category_source: 'user', needs_review: 0, updated_at: now() });
      return true;
    default:
      throw new HttpError(422, 'Unknown action.');
  }
}

async function addNote(user, id, body) {
  const thread = await loadThread(user, id);
  const text = String(body || '').trim().slice(0, 5000);
  if (!text) throw new HttpError(422, 'Note cannot be empty.');
  const t = now();
  await insertId('notes', { thread_id: id, lead_id: thread.lead_id, user_id: user.id, body: text, created_at: t, updated_at: t });
}

async function addTag(user, id, tag) {
  const thread = await loadThread(user, id);
  const clean = String(tag || '').trim().toLowerCase().replace(/[^a-z0-9 _-]/g, '').slice(0, 64);
  if (!clean || !thread.lead_id) throw new HttpError(422, 'Invalid tag.');
  await db('lead_tags').insert({ lead_id: thread.lead_id, tag: clean }).onConflict(['lead_id', 'tag']).ignore();
}

async function removeTag(user, id, tag) {
  const thread = await loadThread(user, id);
  if (thread.lead_id) await db('lead_tags').where({ lead_id: thread.lead_id, tag: String(tag || '') }).del();
}

/** Render a snippet template for the thread's lead. */
async function renderSnippet(user, threadId, snippetId) {
  const thread = await loadThread(user, threadId);
  const snip = await db('templates').where({ id: snippetId, kind: 'snippet' }).andWhere((w) => w.where({ user_id: user.id }).orWhere({ is_shared: 1 })).first();
  if (!snip) throw new HttpError(404, 'Snippet not found.');
  const lead = thread.lead_id ? await db('leads').where({ id: thread.lead_id }).first() : null;
  const mailbox = await db('mailboxes').where({ id: thread.mailbox_id }).first();
  const name = mailbox?.display_name || user.name || '';
  const vars = { ...(lead ? leadVars(lead) : {}), sender_name: name, sender_first_name: name.split(/\s+/)[0] || '', sender_email: mailbox?.email || '' };
  return render(snip.body || '', { vars, format: 'text', seed: `${threadId}:${snippetId}:${Date.now()}` }).output;
}

function quoteText(m) {
  const when = new Date(Number(m.received_at || m.sent_at || now())).toUTCString();
  const who = m.from_name ? `${m.from_name} <${m.from_email}>` : (m.from_email || '');
  const body = String(m.reply_text || m.text_body || m.body_text || '').trim().split('\n').map((l) => `> ${l}`).join('\n');
  return `\n\nOn ${when}, ${who} wrote:\n${body}`;
}

function buildReferences(prevRefs, prevId) {
  const ids = String(prevRefs || '').split(/\s+/).filter(Boolean);
  if (prevId) ids.push(prevId);
  return [...new Set(ids)].slice(-10).join(' ');
}

/** Send via the thread mailbox and record a manual outbound message. */
async function sendFromThread(user, thread, mailbox, { to, subject, text, inReplyTo = null, references = null, appendSent = true }) {
  const domain = domainOf(mailbox.email) || 'localhost';
  const messageId = `<${randomAlnum(24)}@${domain}>`;
  const mail = {
    from: { name: mailbox.display_name || '', address: mailbox.email },
    to, subject, text, messageId, date: new Date(),
    inReplyTo: inReplyTo || undefined, references: references || undefined,
    replyTo: mailbox.reply_to || undefined,
  };
  const transport = createSmtpTransport(mailbox);
  let info;
  try {
    info = await transport.sendMail(mail);
  } catch (err) {
    throw new HttpError(502, `Sending failed: ${describeError(err)}`);
  } finally {
    transport.close();
  }
  const t = now();
  const id = await insertId('outbound_messages', {
    msg_ref: randomAlnum(16), kind: 'manual', campaign_id: thread.campaign_id, campaign_lead_id: thread.campaign_lead_id,
    lead_id: thread.lead_id, thread_id: thread.id, mailbox_id: mailbox.id, user_id: user.id, to_email: normalizeEmail(to).slice(0, 191),
    status: 'sent', scheduled_at: t, sent_at: t, attempt: 1, message_id_header: messageId, in_reply_to: inReplyTo,
    references_text: references, subject: String(subject).slice(0, 2000), body_text: text,
    smtp_response: info?.response ? String(info.response).slice(0, 1000) : null, created_at: t, updated_at: t,
  });
  if (appendSent) {
    try {
      await appendToSent(mailbox, await buildRaw(mail));
    } catch (err) {
      log.warn({ err: err.message, mailbox: mailbox.email }, 'append to Sent failed (non-fatal)');
    }
  }
  return id;
}

/** Reply to the conversation (FR-UBX-4). */
async function reply(user, threadId, { body, quote = true, signature = true }) {
  const thread = await loadThread(user, threadId);
  const mailbox = await db('mailboxes').where({ id: thread.mailbox_id }).first();
  if (!mailbox) throw new HttpError(422, 'Mailbox no longer exists.');
  const text0 = String(body || '').trim();
  if (!text0) throw new HttpError(422, 'Write a message first.');
  const last = await db('inbound_messages').where({ thread_id: thread.id }).whereNot({ kind: 'bounce' }).orderBy('received_at', 'desc').first();
  const lastOut = await db('outbound_messages').where({ thread_id: thread.id }).orWhere((w) => { if (thread.campaign_lead_id) w.where({ campaign_lead_id: thread.campaign_lead_id, status: 'sent' }); else w.whereRaw('1=0'); })
    .orderBy('sent_at', 'desc').first();
  const lead = thread.lead_id ? await db('leads').where({ id: thread.lead_id }).first() : null;
  const to = last?.from_email || lead?.email;
  if (!to || !isValidEmail(to)) throw new HttpError(422, 'No valid recipient for this conversation.');
  const prevSubject = last?.subject || lastOut?.subject || thread.subject || '';
  const subject = /^re:/i.test(prevSubject) ? prevSubject : `Re: ${prevSubject || baseSubject(thread.subject)}`;
  let text = text0;
  if (signature && mailbox.signature_text) text += `\n\n${mailbox.signature_text}`;
  if (quote && (last || lastOut)) text += quoteText(last || { ...lastOut, from_email: mailbox.email, from_name: mailbox.display_name });
  const inReplyTo = last?.message_id_header || lastOut?.message_id_header || null;
  const references = buildReferences(last?.references_text || lastOut?.references_text, inReplyTo);
  await sendFromThread(user, thread, mailbox, { to, subject, text, inReplyTo, references });
  const t = now();
  await db('threads').where({ id: thread.id }).update({
    first_replied_at: thread.first_replied_at || t, last_message_at: t, status: 'read', needs_review: 0,
    message_count: (Number(thread.message_count) || 0) + 1, updated_at: t,
  });
}

/** Forward the latest inbound message to any address (FR-UBX-6). */
async function forward(user, threadId, { to, note }) {
  const thread = await loadThread(user, threadId);
  const target = normalizeEmail(to);
  if (!isValidEmail(target)) throw new HttpError(422, 'Enter a valid email address.');
  const mailbox = await db('mailboxes').where({ id: thread.mailbox_id }).first();
  const last = await db('inbound_messages').where({ thread_id: thread.id }).orderBy('received_at', 'desc').first();
  if (!last) throw new HttpError(422, 'Nothing to forward yet.');
  const when = new Date(Number(last.received_at)).toUTCString();
  const text = `${String(note || '').trim()}\n\n---------- Forwarded message ----------\nFrom: ${last.from_name ? `${last.from_name} <${last.from_email}>` : last.from_email}\nDate: ${when}\nSubject: ${last.subject || ''}\n\n${last.text_body || ''}`.trim();
  await sendFromThread(user, thread, mailbox, { to: target, subject: `Fwd: ${last.subject || thread.subject || ''}`, text, appendSent: true });
}

/** Add an alternative contact (from an OOO / referral) as a lead in the thread's campaign (FR-OOO-6). */
async function addContact(user, threadId, email) {
  const thread = await loadThread(user, threadId);
  const e = normalizeEmail(email);
  if (!isValidEmail(e)) throw new HttpError(422, 'Invalid email address.');
  let lead = await db('leads').where({ email: e }).first();
  const source = thread.lead_id ? await db('leads').where({ id: thread.lead_id }).first() : null;
  if (!lead) {
    const t = now();
    const tz = resolveTimezone({ timezone: source?.timezone, country: source?.country });
    const id = await insertId('leads', {
      email: e, email_domain: domainOf(e), company: source?.company || null, website: source?.website || null,
      country: source?.country || null, city: source?.city || null, timezone: tz.timezone, timezone_source: tz.source,
      custom_json: js({ referred_by: source?.email || null }), content_json: js({}), owner_user_id: user.id, created_at: t, updated_at: t,
    });
    lead = await db('leads').where({ id }).first();
  }
  let result = null;
  if (thread.campaign_id) result = await enrollLeads(thread.campaign_id, [lead.id], { userId: user.id, skipActiveElsewhere: true });
  return { lead, result };
}

module.exports = {
  allCategories, listThreads, sidebarCounts, filterOptions, loadThread, loadInbound, threadDetail, markRead, setStatus,
  bulkStatus, setCategory, assign, leadAction, addNote, addTag, removeTag, renderSnippet, reply, forward, addContact,
};
