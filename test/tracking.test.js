'use strict';
const { setupDb, createUser, createMailbox, createLead, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { now, insertId } = require('../src/db');
const tokens = require('../src/lib/tokens');
const { setSetting } = require('../src/services/settings');
const { createApp } = require('../src/web/app');
const { classifyOpen, classifyClick } = require('../src/modules/tracking/bots');

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

async function fixture() {
  const owner = await createUser({ email: `o${Math.random()}@x.test` });
  const mb = await createMailbox();
  const lead = await createLead();
  const t = now();
  const campaignId = await insertId('campaigns', { owner_user_id: owner.id, name: 'C', status: 'active', created_at: t, updated_at: t });
  const clId = await insertId('campaign_leads', { campaign_id: campaignId, lead_id: lead.id, mailbox_id: mb.id, status: 'waiting', created_at: t, updated_at: t });
  const ref = `ref${Math.floor(Math.random() * 1e9)}`;
  const msgId = await insertId('outbound_messages', {
    msg_ref: ref, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: clId, lead_id: lead.id, mailbox_id: mb.id,
    status: 'sent', sent_at: t - 3600000, created_at: t, updated_at: t,
  });
  await db('tracked_links').insert({ outbound_message_id: msgId, idx: 0, url: 'https://example.com/pricing?a=1' });
  await db('tracked_links').insert({ outbound_message_id: msgId, idx: 1, url: 'https://example.com/about' });
  const queuedId = await insertId('outbound_messages', {
    msg_ref: `${ref}q`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: clId, lead_id: lead.id, mailbox_id: mb.id,
    status: 'queued', scheduled_at: t + 3600000, created_at: t, updated_at: t,
  });
  return { lead, mb, campaignId, clId, ref, msgId, queuedId };
}

test('bot classification heuristics', () => {
  assert.equal(classifyOpen({ ua: CHROME }), 'human');
  assert.equal(classifyOpen({ ua: 'Mozilla/5.0' }), 'proxy');
  assert.equal(classifyOpen({ ua: 'Mozilla/5.0 (Windows NT 5.1) GoogleImageProxy' }), 'human');
  assert.equal(classifyOpen({ ua: 'Barracuda Sentinel' }), 'probable_bot');
  assert.equal(classifyOpen({ ua: CHROME, method: 'HEAD' }), 'probable_bot');
  assert.equal(classifyOpen({ ua: CHROME, sentAt: 1000, at: 5000 }), 'probable_bot');
  assert.equal(classifyClick({ ua: CHROME, recentOtherLinkClicks: 2 }), 'probable_bot');
  assert.equal(classifyClick({ ua: 'python-requests/2.31' }), 'probable_bot');
});

test('public tracking endpoints', async (t) => {
  await setupDb();
  const app = createApp();

  await t.test('open pixel returns a GIF and records human/proxy/bot opens', async () => {
    const f = await fixture();
    const tok = tokens.openToken(f.ref);
    const res = await request(app).get(`/o/${tok}.gif`).set('User-Agent', CHROME);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'image/gif');
    assert.match(res.headers['cache-control'], /no-store/);
    await request(app).get(`/o/${tok}.gif`).set('User-Agent', 'Mozilla/5.0');
    await request(app).get(`/o/${tok}.gif`).set('User-Agent', 'Mimecast scanner');
    const evs = await db('events').where({ outbound_message_id: f.msgId, type: 'open' }).orderBy('id');
    assert.deepEqual(evs.map((e) => e.classification), ['human', 'proxy', 'probable_bot']);
    assert.equal(Number(evs[0].campaign_id), f.campaignId);
    assert.ok(evs[0].ip_hash && !evs[0].ip_hash.includes('.'));
    const m = await db('outbound_messages').where({ id: f.msgId }).first();
    assert.ok(m.opened_at);
  });

  await t.test('proxy-only open does not set opened_at', async () => {
    const f = await fixture();
    await request(app).get(`/o/${tokens.openToken(f.ref)}.gif`).set('User-Agent', 'Mozilla/5.0');
    const m = await db('outbound_messages').where({ id: f.msgId }).first();
    assert.equal(m.opened_at, null);
  });

  await t.test('invalid tokens are safe', async () => {
    const res = await request(app).get('/o/garbage.gif');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'image/gif');
    const forged = await request(app).get(`/o/oabc.000000000000.gif`);
    assert.equal(forged.status, 200);
    const c = await request(app).get('/c/nonsense');
    assert.equal(c.status, 302);
    assert.equal(c.headers.location, '/');
  });

  await t.test('click redirects and records', async () => {
    const f = await fixture();
    const res = await request(app).get(`/c/${tokens.clickToken(f.ref, 0)}`).set('User-Agent', CHROME);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, 'https://example.com/pricing?a=1');
    const ev = await db('events').where({ outbound_message_id: f.msgId, type: 'click' }).first();
    assert.equal(ev.classification, 'human');
    assert.match(ev.meta_json, /pricing/);
    assert.ok((await db('outbound_messages').where({ id: f.msgId }).first()).clicked_at);
    // a second, different link within 2 s looks like a scanner
    await request(app).get(`/c/${tokens.clickToken(f.ref, 1)}`).set('User-Agent', CHROME);
    const evs = await db('events').where({ outbound_message_id: f.msgId, type: 'click' }).orderBy('id');
    assert.equal(evs[1].classification, 'probable_bot');
  });

  await t.test('one-click unsubscribe suppresses and stops enrollments (AT-10)', async () => {
    const f = await fixture();
    const tok = tokens.unsubToken(f.lead.id, f.ref);
    const res = await request(app).post(`/u/${tok}`).type('form').send('List-Unsubscribe=One-Click');
    assert.equal(res.status, 200);
    assert.ok(await db('suppressions').where({ value: f.lead.email }).first());
    const cl = await db('campaign_leads').where({ id: f.clId }).first();
    assert.equal(cl.status, 'unsubscribed');
    const q = await db('outbound_messages').where({ id: f.queuedId }).first();
    assert.equal(q.status, 'cancelled');
    const ev = await db('events').where({ type: 'unsubscribe', lead_id: f.lead.id }).first();
    assert.equal(Number(ev.campaign_id), f.campaignId);
  });

  await t.test('GET unsubscribe shows confirmation page and is idempotent', async () => {
    const f = await fixture();
    const tok = tokens.unsubToken(f.lead.id, f.ref);
    const a = await request(app).get(`/u/${tok}`);
    assert.equal(a.status, 200);
    assert.match(a.text, /unsubscribed/i);
    await request(app).get(`/u/${tok}`);
    const n = await db('events').where({ type: 'unsubscribe', lead_id: f.lead.id }).count({ n: '*' }).first();
    assert.equal(Number(n.n), 1);
    const reason = await request(app).post(`/u/${tok}/reason`).type('form').send({ reason: 'too_many' });
    assert.equal(reason.status, 200);
    const preview = await request(app).get('/u/preview');
    assert.equal(preview.status, 200);
    const bad = await request(app).get('/u/bad.token');
    assert.equal(bad.status, 404);
  });

  await t.test('meeting webhook stops enrollments', async () => {
    const f = await fixture();
    await setSetting('meeting_webhook_secret', 'sekret-123');
    const wrong = await request(app).post('/hooks/meeting/nope').send({ email: f.lead.email });
    assert.equal(wrong.status, 404);
    const res = await request(app).post('/hooks/meeting/sekret-123')
      .send({ triggerEvent: 'BOOKING_CREATED', payload: { attendees: [{ email: f.lead.email.toUpperCase() }] } });
    assert.equal(res.status, 200);
    assert.equal(res.body.matched, 1);
    const cl = await db('campaign_leads').where({ id: f.clId }).first();
    assert.equal(cl.status, 'meeting_booked');
    assert.ok(await db('events').where({ type: 'meeting', lead_id: f.lead.id }).first());
    const cancel = await request(app).post('/hooks/meeting/sekret-123').send({ event: 'invitee.canceled', payload: { email: f.lead.email } });
    assert.equal(cancel.body.emails, 0);
  });

  await t.test('tracking host verification', async () => {
    const t0 = now();
    await db('domains').insert({ name: 'verify.test', tracking_host: 'track.verify.test', tracking_verify_token: 'tok-abc', created_at: t0, updated_at: t0 });
    const res = await request(app).get('/.well-known/mailer-verify').set('Host', 'track.verify.test');
    assert.equal(res.status, 200);
    assert.equal(res.text, 'tok-abc');
    const other = await request(app).get('/.well-known/mailer-verify').set('Host', 'unknown.test');
    assert.equal(other.status, 404);
  });

  await db.destroy();
});
