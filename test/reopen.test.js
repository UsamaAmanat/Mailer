'use strict';
/**
 * Regression: a completed campaign must pick up leads that are added,
 * restarted or resumed, and "restart from step 1" must send step 1 again.
 */
const { setupDb, createLead, createMailbox, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { now, insertId, js } = require('../src/db');
const engine = require('../src/modules/engine');
const { enrollLeads } = require('../src/services/enrollment');
const leadState = require('../src/services/leadState');
const { applyLeadAction } = require('../src/modules/campaigns/service');

const sent = [];
engine.setTransportFactory(() => ({
  sendMail: async (m) => { sent.push(m); return { messageId: m.messageId, response: '250 OK' }; },
  close: () => {},
}));

const ALWAYS_OPEN = { days: [1, 2, 3, 4, 5, 6, 7], windows: [{ start: '00:00', end: '23:59' }], start_jitter_min: 0 };

/** One-step campaign (email only) that is already completed. */
async function completedCampaign() {
  const t = now();
  const mb = await createMailbox({ imap_last_sync_at: t });
  const campaignId = await insertId('campaigns', {
    name: 'done', status: 'completed', completed_at: t, launched_at: t - 86400000,
    settings_json: js({ timezone_mode: 'fixed', timezone: 'UTC', schedule: ALWAYS_OPEN, validate_before_send: false, unsubscribe_required: false }),
    created_at: t, updated_at: t,
  });
  await db('campaign_mailboxes').insert({ campaign_id: campaignId, mailbox_id: mb.id });
  const nodeId = await insertId('sequence_nodes', { campaign_id: campaignId, type: 'email', is_root: 1, position: 1, config_json: js({ step_number: 1, thread_mode: 'new', body_format: 'text' }), created_at: t, updated_at: t });
  await insertId('step_variants', { node_id: nodeId, label: 'A', subject: 'Hi {{first_name}}', body: 'Hello', weight: 1, is_active: 1, created_at: t, updated_at: t });
  return { campaignId, nodeId };
}

/** Run send ticks until nothing more happens (gaps are 0 in test mailboxes). */
async function drain() {
  for (let i = 0; i < 4; i++) await engine.runSendTick({ deadline: Date.now() + 10000 });
}

test('adding a lead to a completed campaign reopens it and the lead is emailed', async () => {
  await setupDb();
  const { campaignId } = await completedCampaign();
  const lead = await createLead();
  const r = await enrollLeads(campaignId, [lead.id]);
  assert.equal(r.added, 1);
  assert.equal(r.reopened, true);
  assert.match(r.note, /reopened/);
  assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, 'active');

  const before = sent.length;
  await drain();
  assert.equal(sent.length - before, 1, 'the new lead received step 1');
  const cl = await db('campaign_leads').where({ campaign_id: campaignId, lead_id: lead.id }).first();
  assert.equal(cl.status, 'completed', 'one-step sequence finished for that lead');
});

test('restart from step 1 re-sends step 1, even in a completed campaign', async () => {
  await setupDb();
  const { campaignId } = await completedCampaign();
  const lead = await createLead();
  await enrollLeads(campaignId, [lead.id]);
  await drain();
  // The engine/maintenance would mark the campaign completed again.
  await db('campaigns').where({ id: campaignId }).update({ status: 'completed' });
  const cl = await db('campaign_leads').where({ campaign_id: campaignId, lead_id: lead.id }).first();
  assert.equal(cl.status, 'completed');

  const campaign = await db('campaigns').where({ id: campaignId }).first();
  const n = await applyLeadAction(campaign, [cl.id], 'restart', { userId: null, step: 1 });
  assert.equal(n, 1);
  assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, 'active');

  const before = sent.length;
  await drain();
  assert.equal(sent.length - before, 1, 'step 1 was sent a second time');
  const msgs = await db('outbound_messages').where({ campaign_lead_id: cl.id, status: 'sent' });
  assert.equal(msgs.length, 2);
});

test('resuming a paused lead in a completed campaign reopens it', async () => {
  await setupDb();
  const { campaignId } = await completedCampaign();
  const lead = await createLead();
  const t = now();
  const clId = await insertId('campaign_leads', { campaign_id: campaignId, lead_id: lead.id, status: 'paused_manual', created_at: t, updated_at: t });
  assert.equal(await leadState.resumeEnrollment(clId), true);
  assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, 'active');
});

test('paused and draft campaigns are not started by adding leads', async () => {
  await setupDb();
  for (const status of ['paused', 'draft']) {
    const { campaignId } = await completedCampaign();
    await db('campaigns').where({ id: campaignId }).update({ status });
    const lead = await createLead();
    const r = await enrollLeads(campaignId, [lead.id]);
    assert.equal(r.reopened, false);
    assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, status);
    assert.match(r.note, status === 'paused' ? /resume/ : /launch/);
  }
});

test.after(() => db.destroy());
