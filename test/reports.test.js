'use strict';
const { setupDb, createUser, createMailbox, createLead, login, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { now, insertId, js } = require('../src/db');
const { runRollup, dayKeyUTC, computeDayRows } = require('../src/modules/reports/rollup');
const q = require('../src/modules/reports/queries');
const { createApp } = require('../src/web/app');

const DAY = 86400000;

async function buildFixture() {
  const admin = await createUser({ email: 'admin@example.com' });
  const mb = await createMailbox({ email: 'sam@sender.test' });
  const t0 = now();
  const yesterday = dayKeyUTC(t0 - DAY);
  const base = Date.parse(`${yesterday}T10:00:00Z`);
  const campaignId = await insertId('campaigns', { owner_user_id: admin.id, name: 'Q1 Outreach', status: 'active', created_at: t0, updated_at: t0 });
  const nodeId = await insertId('sequence_nodes', { campaign_id: campaignId, type: 'email', config_json: js({ step_number: 1 }), is_root: 1, created_at: t0, updated_at: t0 });
  const va = await insertId('step_variants', { node_id: nodeId, label: 'A', subject: 'Hello A', body: 'x', created_at: t0, updated_at: t0 });
  const vb = await insertId('step_variants', { node_id: nodeId, label: 'B', subject: 'Hello B', body: 'x', created_at: t0, updated_at: t0 });

  const leads = [];
  for (let i = 0; i < 4; i++) leads.push(await createLead({ email: `l${i}@acme.test` }));
  const cls = [];
  for (const l of leads) cls.push(await insertId('campaign_leads', { campaign_id: campaignId, lead_id: l.id, mailbox_id: mb.id, status: 'waiting', steps_sent: 1, first_sent_at: base, created_at: t0, updated_at: t0 }));

  const msg = async (i, variant, extra) => insertId('outbound_messages', {
    msg_ref: `m${i}${Math.floor(Math.random() * 1e9)}`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: cls[i], lead_id: leads[i].id,
    node_id: nodeId, variant_id: variant, mailbox_id: mb.id, status: 'sent', sent_at: base, created_at: t0, updated_at: t0, ...extra,
  });
  const m1 = await msg(0, va);
  const m2 = await msg(1, vb);
  await msg(2, va, { bounce_type: 'hard', bounced_at: base + 3600000 });
  await msg(3, vb, { status: 'failed', sent_at: null, bounce_type: 'hard', bounced_at: base });

  const ev = (type, m, cl, lead, at, extra = {}) => db('events').insert({
    type, outbound_message_id: m, campaign_lead_id: cl, lead_id: lead, campaign_id: campaignId, mailbox_id: mb.id,
    occurred_at: at, created_at: t0, ...extra,
  });
  await ev('open', m1, cls[0], leads[0].id, base + 3600000, { classification: 'human' });
  await ev('open', m1, cls[0], leads[0].id, base + 7200000, { classification: 'human' });
  await ev('open', m2, cls[1], leads[1].id, base + 3600000, { classification: 'proxy' });
  await ev('open', m2, cls[1], leads[1].id, base + 3600000, { classification: 'probable_bot' });
  await ev('click', m1, cls[0], leads[0].id, base + 3 * 3600000, { classification: 'human' });
  await ev('click', m2, cls[1], leads[1].id, base + 3 * 3600000, { classification: 'probable_bot' });
  // L1 replied (interested) and stopped
  await db('campaign_leads').where({ id: cls[0] }).update({ status: 'replied', replied_at: base + 4 * 3600000, reply_category: 'interested' });
  await ev('reply', m1, cls[0], leads[0].id, base + 4 * 3600000);
  // L2 replied without replied_at (continue on reply), not interested
  await ev('reply', m2, cls[1], leads[1].id, base + 5 * 3600000);
  await db('inbound_messages').insert({ mailbox_id: mb.id, campaign_lead_id: cls[1], lead_id: leads[1].id, uid: 1, kind: 'reply', category: 'not_interested', received_at: base + 5 * 3600000, created_at: t0 });
  // unsubscribe twice the same day -> counted once
  await ev('unsubscribe', m2, null, leads[1].id, base + 6 * 3600000);
  await ev('unsubscribe', m2, null, leads[1].id, base + 6.5 * 3600000);
  await ev('meeting', null, null, leads[0].id, base + 7 * 3600000);
  return { admin, mb, campaignId, nodeId, va, vb, yesterday, cls, leads };
}

function sumRows(rows) {
  return q.totals(rows.map((r) => ({ ...r })));
}

test('reports', async (t) => {
  await setupDb();
  const fx = await buildFixture();

  await t.test('computeDayRows attributes metrics correctly', async () => {
    const rows = await computeDayRows(fx.yesterday);
    const tot = sumRows(rows);
    assert.equal(tot.sent, 4);
    assert.equal(tot.bounced, 2);
    assert.equal(tot.delivered, 2);
    assert.equal(tot.opens, 1);
    assert.equal(tot.opens_proxy, 1);
    assert.equal(tot.clicks, 1);
    assert.equal(tot.replies, 2);
    assert.equal(tot.positive, 1);
    assert.equal(tot.unsubscribes, 1);
    assert.equal(tot.meetings, 1);
    const a = rows.find((r) => r.variant_id === fx.va);
    assert.equal(a.sent, 2);
    assert.equal(a.bounced, 1);
    assert.equal(a.opens, 1);
    assert.equal(a.clicks, 1);
    assert.equal(a.replies, 1);
    assert.equal(a.positive, 1);
    assert.equal(a.user_id, Number(fx.admin.id));
    const b = rows.find((r) => r.variant_id === fx.vb);
    assert.equal(b.replies, 1);
    assert.equal(b.positive, 0);
    assert.equal(b.unsubscribes, 1);
  });

  await t.test('runRollup is idempotent', async () => {
    await runRollup({ deadline: now() + 30000 });
    const first = await db('daily_stats').where({ day: fx.yesterday }).orderBy('id');
    await runRollup({ deadline: now() + 30000 });
    const second = await db('daily_stats').where({ day: fx.yesterday });
    assert.equal(first.length, second.length);
    assert.deepEqual(sumRows(second), sumRows(first));
    assert.equal(sumRows(second).sent, 4);
  });

  await t.test('loadStats merges live today rows', async () => {
    const t0 = now();
    await insertId('outbound_messages', {
      msg_ref: `today${Math.floor(Math.random() * 1e9)}`, kind: 'campaign', campaign_id: fx.campaignId, campaign_lead_id: fx.cls[2],
      lead_id: fx.leads[2].id, node_id: fx.nodeId, variant_id: fx.va, mailbox_id: fx.mb.id, status: 'sent', sent_at: t0, created_at: t0, updated_at: t0,
    });
    const r = q.resolveRange('7d');
    const rows = await q.loadStats({ from: r.from, to: r.to, campaignIds: null });
    assert.equal(q.totals(rows).sent, 5);
    const scoped = await q.loadStats({ from: r.from, to: r.to, campaignIds: [999999] });
    assert.equal(q.totals(scoped).sent, 0);
  });

  await t.test('helpers', () => {
    assert.ok(q.zConfidence(30, 100, 10, 100) > 0.99);
    assert.ok(Math.abs(q.zConfidence(10, 100, 10, 100) - 0.5) < 0.01);
    assert.equal(q.median([5, 1, 3]), 3);
    assert.equal(q.median([]), null);
    assert.equal(q.resolveRange('custom', '2026-01-10', '2026-01-01').from, '2026-01-01');
    const csv = q.toCsv(['a', 'b'], [['=cmd', 'x,y']]);
    assert.ok(csv.startsWith('﻿'));
    assert.match(csv, /'=cmd,"x,y"/);
  });

  await t.test('dashboard and report pages render', async () => {
    const app = createApp();
    const agent = await login(request.agent(app), 'admin@example.com');
    const home = await agent.get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /Mailbox health/);
    for (const range of ['today', '7d', '30d']) assert.equal((await agent.get(`/?range=${range}`)).status, 200);
    for (const tab of ['campaigns', 'steps', 'mailboxes', 'team', 'timeline']) {
      const r = await agent.get(`/reports?tab=${tab}&range=30d`);
      assert.equal(r.status, 200, `tab ${tab}`);
    }
    const withCampaign = await agent.get(`/reports?tab=campaigns&campaign_id=${fx.campaignId}`);
    assert.match(withCampaign.text, /Funnel/);
    const steps = await agent.get(`/reports?tab=steps&campaign_id=${fx.campaignId}&range=all`);
    assert.match(steps.text, /Hello A/);
    const custom = await agent.get('/reports?tab=timeline&range=custom&from=2026-01-01&to=2026-01-31');
    assert.equal(custom.status, 200);
    const csv = await agent.get('/reports/export.csv?tab=campaigns&range=all');
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.ok(csv.text.startsWith('﻿'));
    assert.match(csv.text, /Q1 Outreach/);
    for (const tab of ['steps', 'mailboxes', 'team', 'timeline']) assert.equal((await agent.get(`/reports/export.csv?tab=${tab}&range=all`)).status, 200);
    const leadsCsv = await agent.get(`/reports/campaigns/${fx.campaignId}/leads.csv`);
    assert.equal(leadsCsv.status, 200);
    assert.match(leadsCsv.text, /l0@acme\.test/);
  });

  await t.test('member only sees own campaigns', async () => {
    const app = createApp();
    await createUser({ email: 'member@example.com', role: 'member' });
    const agent = await login(request.agent(app), 'member@example.com');
    const r = await agent.get('/reports?tab=campaigns&range=all');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /Q1 Outreach<\/a>/);
    const leadsCsv = await agent.get(`/reports/campaigns/${fx.campaignId}/leads.csv`);
    assert.equal(leadsCsv.status, 404);
    assert.equal((await agent.get('/')).status, 200);
  });

  await db.destroy();
});
