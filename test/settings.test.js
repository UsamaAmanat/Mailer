'use strict';
const { setupDb, createUser, login, csrf, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const request = require('supertest');
const { now, insertId, js } = require('../src/db');
const { encrypt } = require('../src/lib/crypto');
const { getSetting } = require('../src/services/settings');
const { notify } = require('../src/services/notify');
const { deliverWebhookJob, signBody } = require('../src/modules/settings/webhooks');
const { runRetention } = require('../src/modules/settings/retention');
const { createApp } = require('../src/web/app');

function startReceiver(status = 200) {
  return new Promise((resolve) => {
    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.statusCode = status;
        res.end('ok');
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, received, url: `http://127.0.0.1:${server.address().port}/hook` }));
  });
}

test('settings, notifications, webhooks, retention', async (t) => {
  await setupDb();
  const app = createApp();
  const admin = await createUser({ email: 'admin@example.com' });
  await createUser({ email: 'member@example.com', role: 'member' });
  const agent = await login(request.agent(app), 'admin@example.com');

  await t.test('all settings tabs render for admins', async () => {
    for (const tab of ['general', 'sending', 'team', 'security', 'categories', 'integrations', 'retention', 'audit', 'status']) {
      const r = await agent.get(`/settings/${tab}`);
      assert.equal(r.status, 200, `tab ${tab}`);
    }
    const r = await agent.get('/settings');
    assert.equal(r.status, 302);
  });

  await t.test('settings are admin only', async () => {
    const member = await login(request.agent(app), 'member@example.com');
    assert.equal((await member.get('/settings/general')).status, 403);
    assert.equal((await member.get('/settings/status')).status, 403);
    assert.equal((await member.get('/notifications')).status, 200);
  });

  await t.test('general and sending settings save', async () => {
    const token = await csrf(agent, '/settings/general');
    const r = await agent.post('/settings/general').type('form').send({
      _csrf: token, company_name: 'Acme Ltd', company_address: '1 Main St', homepage_url: 'https://acme.test', default_timezone: 'Europe/London', system_mailbox_id: '',
    });
    assert.equal(r.status, 302);
    const g = await getSetting('general');
    assert.equal(g.company_name, 'Acme Ltd');
    assert.equal(g.default_timezone, 'Europe/London');
    const bad = await agent.post('/settings/general').type('form').send({ _csrf: token, default_timezone: 'Mars/Base' });
    assert.equal(bad.status, 422);
    await agent.post('/settings/sending').type('form').send({ _csrf: token, global_hourly_cap: '120', global_daily_cap: '900', imap_stale_hours: '3', paused: 'on' });
    const s = await getSetting('sending');
    assert.equal(s.paused, true);
    assert.equal(s.global_hourly_cap, 120);
    await agent.post('/settings/sending/toggle').type('form').send({ _csrf: token });
    assert.equal((await getSetting('sending')).paused, false);
    assert.ok(await db('audit_log').where({ action: 'settings.general' }).first());
  });

  await t.test('team invite, role rules and deactivate', async () => {
    const token = await csrf(agent, '/settings/team');
    const r = await agent.post('/settings/team/invite').type('form').send({ _csrf: token, email: 'new@example.com', name: 'Newbie', role: 'member' });
    assert.equal(r.status, 302);
    const u = await db('users').where({ email: 'new@example.com' }).first();
    assert.ok(u.invite_token);
    assert.ok(Number(u.invite_expires_at) > now());
    const page = await agent.get('/settings/team');
    assert.match(page.text, new RegExp(`/invite/${u.invite_token}`));
    const dup = await agent.post('/settings/team/invite').type('form').send({ _csrf: token, email: 'new@example.com', role: 'member' });
    assert.equal(dup.status, 422);
    // the only admin cannot be demoted, nor deactivate themselves
    const demote = await agent.post(`/settings/team/${admin.id}/role`).type('form').send({ _csrf: token, role: 'member' });
    assert.equal(demote.status, 422);
    const self = await agent.post(`/settings/team/${admin.id}/deactivate`).type('form').send({ _csrf: token });
    assert.equal(self.status, 422);
    const member = await db('users').where({ email: 'member@example.com' }).first();
    await agent.post(`/settings/team/${member.id}/deactivate`).type('form').send({ _csrf: token });
    assert.equal((await db('users').where({ id: member.id }).first()).is_active, 0);
    await agent.post(`/settings/team/${member.id}/reactivate`).type('form').send({ _csrf: token });
    assert.equal((await db('users').where({ id: member.id }).first()).is_active, 1);
  });

  await t.test('category rules save and custom categories', async () => {
    const token = await csrf(agent, '/settings/categories');
    await agent.post('/settings/categories/custom').type('form').send({ _csrf: token, label: 'Pricing question', color: 'blue' });
    const r = await agent.post('/settings/categories').type('form').send({
      _csrf: token, threshold: '0.6',
      'rules[0][category]': 'interested', 'rules[0][weight]': '2', 'rules[0][phrases]': 'Sounds good\nTell me more\n',
      'rules[1][category]': 'custom_pricing_question', 'rules[1][weight]': '1', 'rules[1][phrases]': 'how much',
      'rules[2][category]': 'not_interested', 'rules[2][weight]': '1', 'rules[2][phrases]': '',
    });
    assert.equal(r.status, 302);
    const rules = await getSetting('category_rules', null);
    assert.equal(rules.threshold, 0.6);
    assert.equal(rules.rules.length, 2);
    assert.deepEqual(rules.rules[0].phrases, ['sounds good', 'tell me more']);
    assert.equal(rules.custom_categories[0].key, 'custom_pricing_question');
  });

  await t.test('webhook delivery is signed and retried on failure', async () => {
    const ok = await startReceiver(200);
    const t0 = now();
    const id = await insertId('webhooks', { url: ok.url, secret_enc: encrypt('whsec'), events_json: js(['*']), is_active: 1, created_at: t0, updated_at: t0 });
    await deliverWebhookJob({ webhookId: id, event: 'reply.received', payload: { lead_id: 7 }, ts: 123 });
    assert.equal(ok.received.length, 1);
    const got = ok.received[0];
    assert.equal(got.headers['x-mailer-event'], 'reply.received');
    const expected = 'sha256=' + crypto.createHmac('sha256', 'whsec').update(got.body).digest('hex');
    assert.equal(got.headers['x-mailer-signature'], expected);
    assert.equal(signBody(got.body, 'whsec'), expected);
    assert.deepEqual(JSON.parse(got.body), { event: 'reply.received', ts: 123, data: { lead_id: 7 } });
    assert.equal((await db('webhooks').where({ id }).first()).last_status, '200');
    ok.server.close();

    const fail = await startReceiver(500);
    await db('webhooks').where({ id }).update({ url: fail.url });
    await assert.rejects(deliverWebhookJob({ webhookId: id, event: 'ping', payload: {} }), /HTTP 500/);
    assert.equal((await db('webhooks').where({ id }).first()).last_status, '500');
    fail.server.close();

    const token = await csrf(agent, '/settings/integrations');
    const create = await agent.post('/settings/webhooks').type('form').send({ _csrf: token, name: 'Zap', url: 'https://hooks.example.com/x', events: ['reply.received', 'meeting.booked'] });
    assert.equal(create.status, 302);
    const row = await db('webhooks').where({ name: 'Zap' }).first();
    assert.deepEqual(JSON.parse(row.events_json), ['reply.received', 'meeting.booked']);
    await agent.post('/settings/integrations/meeting/regenerate').type('form').send({ _csrf: token });
    const secret = await getSetting('meeting_webhook_secret', null);
    assert.ok(secret && secret.length > 10);
    const page = await agent.get('/settings/integrations');
    assert.match(page.text, new RegExp(`/hooks/meeting/${secret}`));
  });

  await t.test('notifications list and mark read', async () => {
    await notify({ userIds: [admin.id], type: 'reply_interested', title: 'Jane is interested', body: 'Sounds good', link: '/inbox' });
    await notify({ userIds: [admin.id], type: 'mailbox_error', title: 'Mailbox paused' });
    const page = await agent.get('/notifications');
    assert.equal(page.status, 200);
    assert.match(page.text, /Jane is interested/);
    const n = await db('notifications').where({ user_id: admin.id, title: 'Jane is interested' }).first();
    const open = await agent.get(`/notifications/${n.id}/open`);
    assert.equal(open.headers.location, '/inbox');
    assert.ok((await db('notifications').where({ id: n.id }).first()).read_at);
    const token = await csrf(agent, '/notifications');
    await agent.post('/notifications/read-all').type('form').send({ _csrf: token });
    const unread = await db('notifications').where({ user_id: admin.id }).whereNull('read_at').count({ n: '*' }).first();
    assert.equal(Number(unread.n), 0);
  });

  await t.test('retention removes old events and blanks old reply bodies', async () => {
    const t0 = now();
    const old = t0 - 400 * 86400000;
    await db('events').insert({ type: 'open', occurred_at: old, created_at: old });
    await db('events').insert({ type: 'open', occurred_at: t0, created_at: t0 });
    await db('inbound_messages').insert({ mailbox_id: 1, uid: 99, kind: 'reply', text_body: 'secret', html_body: '<p>secret</p>', from_email: 'x@y.test', received_at: t0 - 800 * 86400000, created_at: t0 });
    const n = await runRetention({ deadline: now() + 20000 });
    assert.ok(n >= 2);
    assert.equal(Number((await db('events').where('occurred_at', '<', t0 - 365 * 86400000).count({ n: '*' }).first()).n), 0);
    assert.ok(await db('events').where({ occurred_at: t0 }).first());
    const im = await db('inbound_messages').where({ uid: 99 }).first();
    assert.equal(im.text_body, null);
    assert.equal(im.from_email, 'x@y.test');
  });

  await t.test('status page lists cron lines and failed jobs can be retried', async () => {
    const t0 = now();
    const jobId = await insertId('jobs', { type: 'webhook.deliver', payload_json: '{}', status: 'failed', attempts: 3, max_attempts: 3, last_error: 'boom', finished_at: t0, created_at: t0 });
    const page = await agent.get('/settings/status');
    assert.match(page.text, /bin\/worker\.js send/);
    assert.match(page.text, /boom/);
    const token = await csrf(agent, '/settings/status');
    await agent.post(`/settings/status/jobs/${jobId}/retry`).type('form').send({ _csrf: token });
    assert.equal((await db('jobs').where({ id: jobId }).first()).status, 'queued');
  });

  await db.destroy();
});
