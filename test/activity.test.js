'use strict';
const { setupDb, createUser, createMailbox, createLead, login, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/web/app');
const { now, insertId, js } = require('../src/db');
const seq = require('../src/modules/campaigns/sequence');
const svc = require('../src/modules/campaigns/service');
const stats = require('../src/modules/campaigns/stats');
const inbox = require('../src/modules/inbox/service');

test('campaign activity and inbox counts', async (t) => {
  await setupDb();
  const app = createApp();
  const admin = await createUser({ email: 'admin@example.com', role: 'admin' });
  const agent = await login(request.agent(app));
  const mb = await createMailbox();
  const campaignId = await svc.createCampaign({ name: 'Activity test', description: '', userId: admin.id });
  const [step] = await seq.emailSteps(campaignId);
  const nodeId = Number(step.node.id);
  const t0 = now() - 86400000;

  // five contacted leads: opened twice (+ one bot open), clicked, bounced hard, unsubscribed, replied
  const L = {};
  for (const key of ['opener', 'clicker', 'bouncer', 'unsub', 'replier']) {
    const lead = await createLead({ email: `${key}@acme.test`, first_name: key });
    const clId = await insertId('campaign_leads', {
      campaign_id: campaignId, lead_id: lead.id, mailbox_id: mb.id, status: 'waiting', steps_sent: 1, created_at: t0, updated_at: t0,
    });
    const msgId = await insertId('outbound_messages', {
      msg_ref: `act${key}`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: clId, lead_id: lead.id, mailbox_id: mb.id,
      node_id: nodeId, to_email: lead.email, status: 'sent', sent_at: t0, created_at: t0, updated_at: t0,
    });
    L[key] = { lead, clId, msgId };
  }
  const ev = (type, k, extra = {}) => insertId('events', {
    type, outbound_message_id: L[k].msgId, campaign_lead_id: L[k].clId, lead_id: L[k].lead.id, campaign_id: campaignId,
    occurred_at: t0 + 60000, created_at: t0, ...extra,
  });
  await db('outbound_messages').where({ id: L.opener.msgId }).update({ opened_at: t0 + 60000 });
  await ev('open', 'opener', { classification: 'human' });
  await ev('open', 'opener', { classification: 'human', occurred_at: t0 + 120000 });
  await ev('open', 'opener', { classification: 'probable_bot' });
  await db('outbound_messages').where({ id: L.clicker.msgId }).update({ clicked_at: t0 + 60000 });
  await ev('click', 'clicker', { classification: 'human', meta_json: js({ url: 'https://example.com/pricing', idx: 0 }) });
  await db('outbound_messages').where({ id: L.bouncer.msgId }).update({ bounce_type: 'hard', bounced_at: t0 + 30000 });
  await ev('bounce', 'bouncer', { meta_json: js({ status: '5.1.1', diagnostic: '550 5.1.1 User unknown' }) });
  await db('campaign_leads').where({ id: L.bouncer.clId }).update({ status: 'bounced' });
  await db('campaign_leads').where({ id: L.unsub.clId }).update({ status: 'unsubscribed', stop_reason: 'unsubscribe', completed_at: t0 + 90000 });
  await ev('unsubscribe', 'unsub', { meta_json: js({ source: 'one_click' }) });
  await insertId('events', { type: 'note', lead_id: L.unsub.lead.id, occurred_at: t0 + 91000, created_at: t0, meta_json: js({ unsubscribe_reason: 'too_many' }) });
  await db('campaign_leads').where({ id: L.replier.clId }).update({ status: 'replied', replied_at: t0 + 100000, reply_category: 'interested' });
  const threadId = await insertId('threads', {
    lead_id: L.replier.lead.id, mailbox_id: mb.id, campaign_id: campaignId, campaign_lead_id: L.replier.clId, subject: 'Re: hi',
    status: 'read', category: 'interested', last_message_at: t0 + 100000, created_at: t0, updated_at: t0,
  });

  await t.test('activity lists the right leads with details', async () => {
    const opened = await stats.activity(campaignId, 'opened');
    assert.equal(opened.total, 1);
    assert.equal(opened.rows[0].email, 'opener@acme.test');
    assert.equal(opened.rows[0].count, 2, 'bot opens are not counted');
    assert.deepEqual(opened.rows[0].steps, [1]);

    const clicked = await stats.activity(campaignId, 'clicked');
    assert.deepEqual(clicked.rows.map((r) => r.urls), [['https://example.com/pricing']]);

    const bounced = await stats.activity(campaignId, 'bounced');
    assert.equal(bounced.total, 1);
    assert.equal(bounced.rows[0].bounce_type, 'hard');
    assert.equal(bounced.rows[0].diagnostic, '550 5.1.1 User unknown');
    assert.equal(bounced.rows[0].step, 1);

    const unsub = await stats.activity(campaignId, 'unsubscribed');
    assert.equal(unsub.rows[0].source, 'one_click');
    assert.equal(unsub.rows[0].reason, 'too_many');

    const replied = await stats.activity(campaignId, 'replied');
    assert.equal(Number(replied.rows[0].thread_id), threadId);

    assert.equal((await stats.activity(campaignId, 'opened', { q: 'nobody' })).total, 0);
    assert.equal((await stats.activity(campaignId, 'opened', { q: 'OPENER' })).total, 1);
  });

  await t.test('overview shows the rates and links to activity; activity tab renders every type', async () => {
    const ov = await agent.get(`/campaigns/${campaignId}`);
    assert.equal(ov.status, 200);
    assert.match(ov.text, /Open rate/);
    assert.match(ov.text, /Unsubscribe rate/);
    const emptyId = await svc.createCampaign({ name: 'Empty', description: '', userId: admin.id });
    const empty = await agent.get(`/campaigns/${emptyId}`);
    assert.match(empty.text, /Not tracked \(plain-text steps\)/, 'default plain-text step cannot track opens');
    const emptyAct = await agent.get(`/campaigns/${emptyId}/activity`);
    assert.match(emptyAct.text, /all steps are plain text/);
    assert.match(ov.text, new RegExp(`/campaigns/${campaignId}/activity\\?type=bounced`));
    assert.match(ov.text, /20\.0%/, 'bounce rate 1 of 5');

    for (const [type, expect] of [['opened', 'opener@acme.test'], ['clicked', 'example.com/pricing'], ['replied', `/inbox\\?thread=${threadId}`],
      ['bounced', 'User unknown'], ['unsubscribed', 'Email app unsubscribe button']]) {
      const res = await agent.get(`/campaigns/${campaignId}/activity?type=${type}`);
      assert.equal(res.status, 200, type);
      assert.match(res.text, new RegExp(expect), type);
    }
    const bogus = await agent.get(`/campaigns/${campaignId}/activity?type=nope`);
    assert.equal(bogus.status, 200);
  });

  await t.test('bounce notifications are not counted as unread inbox mail', async () => {
    const tt = now();
    await insertId('threads', {
      lead_id: L.bouncer.lead.id, mailbox_id: mb.id, campaign_id: campaignId, subject: 'Undeliverable', status: 'unread',
      category: 'bounce', last_message_at: tt, created_at: tt, updated_at: tt,
    });
    await insertId('threads', {
      lead_id: L.opener.lead.id, mailbox_id: mb.id, campaign_id: campaignId, subject: 'Re: hi', status: 'unread',
      category: null, last_message_at: tt, created_at: tt, updated_at: tt,
    });
    const counts = await inbox.sidebarCounts(admin);
    const list = await inbox.listThreads(admin, {});
    assert.equal(counts.all, list.total, 'All conversations count matches the list');
    assert.equal(counts.unread, (await inbox.listThreads(admin, { status: 'unread' })).total);
    assert.equal(counts.category.bounce, 1, 'still shown under the Bounce category');
  });
});
