'use strict';
const H = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { DateTime } = require('luxon');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');

// Stub SMTP/IMAP before the inbox service is loaded (it destructures these on require).
const mail = require('../src/services/mail');
const sentMail = [];
mail.createSmtpTransport = () => {
  const t = nodemailer.createTransport({ jsonTransport: true });
  const send = t.sendMail.bind(t);
  t.sendMail = async (m) => { sentMail.push(m); return send(m); };
  return t;
};
mail.appendToSent = async () => true;

const express = require('express');
const request = require('supertest');
const config = require('../src/config');
const mw = require('../src/web/middleware');
const { db, now, js, insertId } = require('../src/db');
const { processParsedMessage } = require('../src/modules/inbox/processor');
const { parseDsn, detectAutoReply, extractReturnDate, stripQuoted, bodyText } = require('../src/modules/inbox/classify');
const { classifyReplyText } = require('../src/modules/inbox/rules');
const { businessDaysAfter } = require('../src/lib/schedule');

const FIX = path.join(__dirname, 'fixtures', 'inbound');
const SUBJECT = 'Quick question about Acme';
let seq = 0;
let owner;

async function fixture(name, sc, extra = {}) {
  const raw = fs.readFileSync(path.join(FIX, name), 'utf8')
    .replace(/__LEAD__/g, extra.lead || sc?.lead.email || 'jane@acme.test')
    .replace(/__MAILBOX__/g, sc?.mailbox.email || 'sam@sender.test')
    .replace(/__MSGID__/g, sc?.msgId || '<out-1@sender.test>')
    .replace(/__SUBJECT__/g, SUBJECT)
    .replace(/__RAND__/g, extra.rand || `r${++seq}`);
  return simpleParser(raw);
}

/** Campaign + mailbox + lead + live enrollment + one sent outbound message. */
async function scenario({ settings = {}, leadEmail, domain } = {}) {
  const n = ++seq;
  const mailbox = await H.createMailbox({ email: `sam${n}@sender.test` });
  const t = now();
  const campaignId = await insertId('campaigns', { owner_user_id: owner.id, name: `C${n}`, status: 'active', settings_json: js(settings), created_at: t, updated_at: t });
  const nodeId = await insertId('sequence_nodes', { campaign_id: campaignId, type: 'email', config_json: js({ step_number: 1 }), is_root: 1, created_at: t, updated_at: t });
  const variantId = await insertId('step_variants', { node_id: nodeId, label: 'A', subject: SUBJECT, body: 'Hi', created_at: t, updated_at: t });
  const email = leadEmail || `lead${n}@${domain || `acme${n}.test`}`;
  const lead = await H.createLead({ email, email_domain: email.split('@')[1], timezone: 'UTC' });
  const enrollmentId = await insertId('campaign_leads', {
    campaign_id: campaignId, lead_id: lead.id, mailbox_id: mailbox.id, status: 'waiting', current_node_id: nodeId,
    next_run_at: t + 86400000, steps_sent: 1, enrolled_at: t, created_at: t, updated_at: t,
  });
  const msgId = `<out-${n}-${Date.now()}@sender.test>`;
  const outboundId = await insertId('outbound_messages', {
    msg_ref: `ref${n}x${Date.now()}`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: enrollmentId, lead_id: lead.id,
    node_id: nodeId, variant_id: variantId, mailbox_id: mailbox.id, to_email: email, status: 'sent', sent_at: t - 3600000,
    message_id_header: msgId, subject: SUBJECT, body_text: 'Hi there', created_at: t, updated_at: t,
  });
  // A queued follow-up that must be cancelled when the lead stops.
  await insertId('outbound_messages', {
    msg_ref: `q${n}x${Date.now()}`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: enrollmentId, lead_id: lead.id,
    node_id: nodeId, mailbox_id: mailbox.id, to_email: email, status: 'queued', scheduled_at: t + 86400000, is_followup: 1, created_at: t, updated_at: t,
  });
  return { mailbox, campaignId, nodeId, variantId, lead, enrollmentId, outboundId, msgId };
}

const enrollment = (sc) => db('campaign_leads').where({ id: sc.enrollmentId }).first();
let uidCounter = 100;
const feed = async (sc, name, extra) => processParsedMessage(sc.mailbox, await fixture(name, sc, extra), { folder: 'INBOX', uid: ++uidCounter, uidvalidity: '1' });

test('inbox module', async (t) => {
  await H.setupDb();
  owner = await H.createUser({ email: 'owner@example.com' });

  // ---------------------------------------------------------------- pure helpers
  await t.test('categorization with negation', () => {
    assert.equal(classifyReplyText("Thanks, but we're not interested.").category, 'not_interested');
    assert.equal(classifyReplyText('I am interested, tell me more about pricing').category, 'interested');
    assert.notEqual(classifyReplyText("I'm not interested at all").category, 'interested');
    assert.equal(classifyReplyText('Please unsubscribe me').category, 'unsubscribe');
    assert.equal(classifyReplyText('Not right now, maybe next quarter').category, 'not_now');
    assert.equal(classifyReplyText('ok').category, 'uncategorized');
    assert.equal(classifyReplyText("Let's book a call, what times work for you?").category, 'meeting');
  });

  await t.test('return date extraction across languages and formats', () => {
    const nowMs = DateTime.fromISO('2026-12-14T09:00', { zone: 'UTC' }).toMillis();
    const d = (iso) => DateTime.fromISO(iso, { zone: 'UTC' }).toMillis();
    assert.equal(extractReturnDate('I will be back on 11 January 2027.', { tz: 'UTC', now: nowMs }), d('2027-01-11'));
    assert.equal(extractReturnDate('Ich bin bis zum 15.01.2027 nicht im Büro', { tz: 'UTC', now: nowMs }), d('2027-01-15'));
    assert.equal(extractReturnDate('Je serai de retour le 8 janvier', { tz: 'UTC', now: nowMs }), d('2027-01-08'));
    assert.equal(extractReturnDate('Estoy fuera hasta el 20 de enero de 2027', { tz: 'UTC', now: nowMs }), d('2027-01-20'));
    assert.equal(extractReturnDate('Back on 01/04/2027', { tz: 'UTC', country: 'US', now: nowMs }), d('2027-01-04'));
    assert.equal(extractReturnDate('Back on 01/04/2027', { tz: 'UTC', country: 'GB', now: nowMs }), d('2027-04-01'));
    assert.equal(extractReturnDate('I am out from December 18 until January 5th.', { tz: 'UTC', now: nowMs }), d('2027-01-05'));
    assert.equal(extractReturnDate('Out of office, limited email access.', { tz: 'UTC', now: nowMs }), null);
  });

  await t.test('quote stripping', () => {
    assert.equal(stripQuoted('Yes please!\n\nOn Mon, Dec 14, 2026 at 10:02 AM Sam <s@x.com> wrote:\n> old'), 'Yes please!');
    assert.equal(stripQuoted('Sure.\n\n________________________________\nFrom: Sam\nSent: Monday\nTo: Jane\n\nold'), 'Sure.');
    assert.equal(stripQuoted('Ok\n\nAm 14.12.2026 um 10:00 schrieb Sam <s@x.com>:\n> alt'), 'Ok');
    assert.equal(stripQuoted('Great\n> quoted line\nThanks\n-- \nJane Doe\nCEO'), 'Great\nThanks');
  });

  await t.test('DSN parsing for all bounce fixtures', async () => {
    const expect = { 'dsn-hard.eml': ['hard', '5.1.1'], 'dsn-soft.eml': ['soft', '4.2.2'], 'bounce-gmail.eml': ['hard', '5.1.1'], 'ndr-outlook.eml': ['hard', '5.4.1'], 'bounce-exim.eml': ['hard', '5.1.1'] };
    for (const [file, [type, status]] of Object.entries(expect)) {
      const p = await fixture(file, null);
      const r = parseDsn(p, { ownEmail: 'sam@sender.test' });
      assert.equal(r.isBounce, true, file);
      assert.equal(r.type, type, file);
      assert.equal(r.status, status, file);
      assert.equal(r.recipient, 'jane@acme.test', file);
      assert.equal(r.originalMessageId, '<out-1@sender.test>', file);
    }
    const reply = await fixture('reply-interested.eml', null);
    assert.equal(parseDsn(reply).isBounce, false);
  });

  await t.test('auto-reply detection', async () => {
    const kinds = { 'ooo-en.eml': 'ooo', 'ooo-de.eml': 'ooo', 'ooo-fr.eml': 'ooo', 'ooo-es.eml': 'ooo', 'auto-reply.eml': 'auto_reply', 'left-company.eml': 'left_company', 'reply-interested.eml': null };
    for (const [file, kind] of Object.entries(kinds)) {
      const p = await fixture(file, null);
      assert.equal(detectAutoReply(p, stripQuoted(bodyText(p))).kind, kind, file);
    }
  });

  // ---------------------------------------------------------------- processing effects
  await t.test('interested reply stops the sequence, threads, notifies, cancels queued', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'reply-interested.eml');
    assert.equal(r.status, 'stored');
    assert.equal(r.kind, 'reply');
    assert.equal(r.category, 'interested');
    const e = await enrollment(sc);
    assert.equal(e.status, 'replied');
    assert.equal(e.reply_category, 'interested');
    assert.ok(e.replied_at);
    const out = await db('outbound_messages').where({ id: sc.outboundId }).first();
    assert.ok(out.replied_at);
    const queued = await db('outbound_messages').where({ campaign_lead_id: sc.enrollmentId, status: 'queued' });
    assert.equal(queued.length, 0, 'queued follow-up cancelled');
    const ev = await db('events').where({ campaign_lead_id: sc.enrollmentId, type: 'reply' }).first();
    assert.equal(Number(ev.node_id), sc.nodeId);
    assert.equal(Number(ev.variant_id), sc.variantId);
    assert.equal(JSON.parse(ev.meta_json).first, true);
    const thread = await db('threads').where({ id: r.threadId }).first();
    assert.equal(thread.status, 'unread');
    assert.equal(thread.category, 'interested');
    assert.equal(Number(thread.campaign_id), sc.campaignId);
    const im = await db('inbound_messages').where({ id: r.inboundId }).first();
    assert.match(im.reply_text, /pricing/);
    assert.doesNotMatch(im.reply_text, /wrote:/);
    const notif = await db('notifications').where({ user_id: owner.id, type: 'reply_interested' }).first();
    assert.ok(notif);

    // Idempotent: the same message (same UID) is not processed twice; same Message-ID on another UID too.
    const parsed = await fixture('reply-interested.eml', sc, { rand: 'dup1' });
    const first = await processParsedMessage(sc.mailbox, parsed, { folder: 'INBOX', uid: 9001, uidvalidity: '1' });
    assert.equal(first.status, 'stored');
    const again = await processParsedMessage(sc.mailbox, parsed, { folder: 'INBOX', uid: 9001, uidvalidity: '1' });
    assert.equal(again.status, 'duplicate');
    const againOtherUid = await processParsedMessage(sc.mailbox, parsed, { folder: 'Junk', uid: 5, uidvalidity: '9' });
    assert.equal(againOtherUid.status, 'duplicate');
    const replies = await db('events').where({ campaign_lead_id: sc.enrollmentId, type: 'reply' });
    assert.equal(replies.length, 2);
  });

  await t.test('not-interested reply categorized correctly (negation)', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'reply-not-interested.eml');
    assert.equal(r.category, 'not_interested');
    assert.equal((await enrollment(sc)).status, 'replied');
  });

  await t.test('meeting & referral categories', async () => {
    const sc = await scenario();
    assert.equal((await feed(sc, 'reply-meeting.eml')).category, 'meeting');
    const sc2 = await scenario();
    assert.equal((await feed(sc2, 'reply-referral.eml')).category, 'wrong_person');
  });

  await t.test('OOO pauses until return date + 1 business day', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'ooo-en.eml');
    assert.equal(r.kind, 'ooo');
    const e = await enrollment(sc);
    assert.equal(e.status, 'paused_ooo');
    const back = DateTime.fromISO('2027-01-11', { zone: 'UTC' }).toMillis();
    assert.equal(Number(r.returnAt), back);
    assert.equal(Number(e.resume_at), businessDaysAfter(back, 1, 'UTC'));
    assert.equal(await db('events').where({ campaign_lead_id: sc.enrollmentId, type: 'reply' }).first(), undefined, 'OOO is not a reply');
    const thread = await db('threads').where({ id: r.threadId }).first();
    assert.equal(thread.category, 'ooo');
    assert.equal(thread.status, 'read');
  });

  await t.test('OOO with ooo_action=stop stops; ignore leaves it running', async () => {
    const sc = await scenario({ settings: { ooo_action: 'stop' } });
    await feed(sc, 'ooo-de.eml');
    assert.equal((await enrollment(sc)).status, 'stopped');
    const sc2 = await scenario({ settings: { ooo_action: 'ignore' } });
    await feed(sc2, 'ooo-fr.eml');
    assert.equal((await enrollment(sc2)).status, 'waiting');
  });

  await t.test('generic auto-reply is recorded but does not stop', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'auto-reply.eml');
    assert.equal(r.kind, 'auto_reply');
    assert.equal((await enrollment(sc)).status, 'waiting');
    assert.ok(await db('events').where({ campaign_lead_id: sc.enrollmentId, type: 'auto_reply' }).first());
  });

  await t.test('left company stops the enrollment', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'left-company.eml');
    assert.equal(r.kind, 'left_company');
    const e = await enrollment(sc);
    assert.equal(e.status, 'stopped');
    assert.equal(e.stop_reason, 'left_company');
  });

  await t.test('hard bounce stops, suppresses and marks the outbound', async () => {
    for (const file of ['dsn-hard.eml', 'bounce-gmail.eml', 'ndr-outlook.eml', 'bounce-exim.eml']) {
      const sc = await scenario();
      const r = await feed(sc, file);
      assert.equal(r.kind, 'bounce', file);
      assert.equal(r.dsnType, 'hard', file);
      const e = await enrollment(sc);
      assert.equal(e.status, 'bounced', file);
      assert.ok(await db('suppressions').where({ value: sc.lead.email, reason: 'hard_bounce' }).first(), file);
      const out = await db('outbound_messages').where({ id: sc.outboundId }).first();
      assert.equal(out.bounce_type, 'hard', file);
      assert.equal((await db('leads').where({ id: sc.lead.id }).first()).global_status, 'bounced', file);
    }
  });

  await t.test('soft bounces count up and stop at the limit', async () => {
    const sc = await scenario({ settings: { soft_bounce_limit: 2 } });
    await feed(sc, 'dsn-soft.eml');
    let e = await enrollment(sc);
    assert.equal(Number(e.soft_bounces), 1);
    assert.equal(e.status, 'waiting');
    await feed(sc, 'dsn-soft.eml');
    e = await enrollment(sc);
    assert.equal(e.status, 'bounced');
    assert.equal(e.stop_reason, 'soft_bounce_limit');
    assert.equal(await db('suppressions').where({ value: sc.lead.email }).first(), undefined, 'soft bounces do not suppress');
  });

  await t.test('unsubscribe reply suppresses and marks unsubscribed', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'reply-unsubscribe.eml');
    assert.equal(r.category, 'unsubscribe');
    assert.equal((await enrollment(sc)).status, 'unsubscribed');
    const s = await db('suppressions').where({ value: sc.lead.email }).first();
    assert.equal(s.reason, 'reply_request');
  });

  await t.test('reply without headers matched by subject (medium) needs review', async () => {
    const sc = await scenario();
    const r = await feed(sc, 'reply-subject-match.eml');
    assert.equal(r.kind, 'reply');
    const im = await db('inbound_messages').where({ id: r.inboundId }).first();
    assert.equal(im.match_confidence, 'medium');
    assert.equal(Number(im.outbound_message_id), sc.outboundId);
    assert.equal((await enrollment(sc)).status, 'replied');
    assert.equal(Number((await db('threads').where({ id: r.threadId }).first()).needs_review), 1);
  });

  await t.test('colleague reply via References attributes to the original lead', async () => {
    const sc = await scenario({ leadEmail: 'jane.col@acme-col.test' });
    const parsed = await fixture('reply-colleague.eml', sc);
    const r = await processParsedMessage(sc.mailbox, parsed, { folder: 'INBOX', uid: ++uidCounter, uidvalidity: '1' });
    assert.equal(r.status, 'stored');
    const im = await db('inbound_messages').where({ id: r.inboundId }).first();
    assert.equal(Number(im.lead_id), sc.lead.id);
    assert.equal(im.match_confidence, 'high');
    assert.equal(im.from_email, 'mark@acme.test');
    assert.doesNotMatch(im.html_body, /<script/);
    assert.equal((await enrollment(sc)).status, 'replied');
  });

  await t.test('stop_company_on_reply stops colleagues in the same campaign', async () => {
    const sc = await scenario({ settings: { stop_company_on_reply: true }, domain: 'bigco.test' });
    const t0 = now();
    const colleague = await H.createLead({ email: 'boss@bigco.test', email_domain: 'bigco.test' });
    const cid = await insertId('campaign_leads', { campaign_id: sc.campaignId, lead_id: colleague.id, mailbox_id: sc.mailbox.id, status: 'active', enrolled_at: t0, created_at: t0, updated_at: t0 });
    await feed(sc, 'reply-not-interested.eml');
    const c = await db('campaign_leads').where({ id: cid }).first();
    assert.equal(c.status, 'stopped');
    assert.equal(c.stop_reason, 'company_replied');
  });

  await t.test('warm-up and unknown senders are not stored', async () => {
    const sc = await scenario();
    assert.equal((await feed(sc, 'warmup.eml')).status, 'skipped');
    const stranger = await fixture('reply-interested.eml', sc, { lead: 'stranger@nowhere.test' });
    stranger.inReplyTo = undefined;
    stranger.references = undefined;
    const r = await processParsedMessage(sc.mailbox, stranger, { folder: 'INBOX', uid: ++uidCounter, uidvalidity: '1' });
    assert.equal(r.status, 'ignored');
  });

  // ---------------------------------------------------------------- routes
  await t.test('inbox UI routes and access control', async () => {
    const current = { id: owner.id };
    const app = express();
    app.set('views', config.dirs.views);
    app.set('view engine', 'ejs');
    app.use(express.urlencoded({ extended: true }));
    app.use(mw.viewHelpers(app));
    app.use(async (req, res, next) => {
      req.session = {};
      const u = await db('users').where({ id: current.id }).first();
      req.user = u;
      Object.assign(res.locals, { user: u, canWrite: u.role !== 'viewer', isAdmin: u.role === 'admin', csrfToken: 'test', nav: { inboxUnread: 0, notifications: 0 } });
      next();
    });
    app.use('/inbox', require('../src/modules/inbox/routes'));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(err.status || 500).send(err.message));

    const sc = await scenario();
    const r = await feed(sc, 'reply-interested.eml');
    const tid = r.threadId;

    let res = await request(app).get('/inbox');
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /Quick question about Acme/);
    assert.match(res.text, /inbox\.css/);

    res = await request(app).get(`/inbox?thread=${tid}`);
    assert.equal(res.status, 200, res.text);
    assert.match(res.text, /Sounds interesting/);
    assert.equal((await db('threads').where({ id: tid }).first()).status, 'read');

    res = await request(app).get(`/inbox/threads/${tid}`).set('HX-Request', 'true');
    assert.equal(res.status, 200);
    assert.match(res.text, /data-thread-id="\d+"/);
    assert.doesNotMatch(res.text, /<html/);

    res = await request(app).get('/inbox/list?status=unread').set('HX-Request', 'true');
    assert.equal(res.status, 200);

    res = await request(app).get('/inbox?q=pricing');
    assert.equal(res.status, 200);
    assert.match(res.text, new RegExp(`data-thread-row="${tid}"`));
    res = await request(app).get('/inbox?q=zzznomatch');
    assert.doesNotMatch(res.text, new RegExp(`data-thread-row="${tid}"`));

    // HTML body route: sanitized + sandbox CSP
    const colSc = await scenario({ leadEmail: 'jane.ui@acme-ui.test' });
    const col = await feed(colSc, 'reply-colleague.eml');
    res = await request(app).get(`/inbox/messages/${col.inboundId}/body`);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-security-policy'], /sandbox/);
    assert.doesNotMatch(res.text, /<script/);
    assert.doesNotMatch(res.text, /tracker\.example/, 'remote images blocked by default');
    res = await request(app).get(`/inbox/messages/${col.inboundId}/body?images=1`);
    assert.match(res.text, /tracker\.example/);

    // Re-categorize via form post
    res = await request(app).post(`/inbox/threads/${tid}/category`).type('form').send({ category: 'not_now' });
    assert.equal(res.status, 302);
    const th = await db('threads').where({ id: tid }).first();
    assert.equal(th.category, 'not_now');
    assert.equal(th.category_source, 'user');
    assert.equal((await enrollment(sc)).reply_category, 'not_now');

    // htmx action returns the thread partial with a toast trigger
    res = await request(app).post(`/inbox/threads/${tid}/note`).set('HX-Request', 'true').type('form').send({ body: 'Call her Tuesday' });
    assert.equal(res.status, 200);
    assert.match(res.headers['hx-trigger'], /toast/);
    assert.match(res.text, /Call her Tuesday/);

    // Reply from the inbox uses the same mailbox and threading headers
    res = await request(app).post(`/inbox/threads/${tid}/reply`).type('form').send({ body: 'Great - pricing attached.', quote: 'on' });
    assert.equal(res.status, 302, res.text);
    const manual = await db('outbound_messages').where({ thread_id: tid, kind: 'manual' }).first();
    assert.ok(manual);
    assert.equal(Number(manual.mailbox_id), sc.mailbox.id);
    const lastIn = await db('inbound_messages').where({ thread_id: tid }).orderBy('received_at', 'desc').first();
    assert.equal(manual.in_reply_to, lastIn.message_id_header);
    assert.match(manual.subject, /^Re: /);
    const sent = sentMail[sentMail.length - 1];
    assert.equal(sent.from.address, sc.mailbox.email);
    assert.equal(sent.to, sc.lead.email);
    assert.match(sent.text, /wrote:\n> /);
    assert.ok((await db('threads').where({ id: tid }).first()).first_replied_at);

    // Meeting booked confirmation button
    res = await request(app).post(`/inbox/threads/${tid}/lead/meeting`).type('form').send({});
    assert.equal(res.status, 302);
    assert.ok(await db('events').where({ lead_id: sc.lead.id, type: 'meeting' }).first());

    // Archive + bulk
    res = await request(app).post(`/inbox/threads/${tid}/archive`).type('form').send({});
    assert.equal((await db('threads').where({ id: tid }).first()).status, 'archived');
    res = await request(app).post('/inbox/bulk').type('form').send({ ids: [String(tid)], action: 'unread' });
    assert.equal((await db('threads').where({ id: tid }).first()).status, 'unread');

    // Member without access to the mailbox cannot see the thread
    const member = await H.createUser({ email: 'member@example.com', role: 'member' });
    current.id = member.id;
    res = await request(app).get(`/inbox/threads/${tid}`).set('HX-Request', 'true');
    assert.equal(res.status, 404);
    res = await request(app).get('/inbox');
    assert.equal(res.status, 200);
    assert.doesNotMatch(res.text, new RegExp(`data-thread-row="${tid}"`));
    res = await request(app).get(`/inbox/messages/${col.inboundId}/body`);
    assert.equal(res.status, 404);
    await db('mailbox_users').insert({ mailbox_id: sc.mailbox.id, user_id: member.id });
    res = await request(app).get(`/inbox/threads/${tid}`).set('HX-Request', 'true');
    assert.equal(res.status, 200);
  });

  await db.destroy();
});
