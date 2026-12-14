'use strict';
const { setupDb, createLead, createMailbox, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { now, insertId, js } = require('../src/db');
const { updateSettings, setStatus } = require('../src/modules/campaigns/service');

/** A campaign with one queued email scheduled 8 hours ahead (queued under an old schedule). */
async function fixture({ attempt = 0, status = 'active' } = {}) {
  const t = now();
  const mb = await createMailbox();
  const lead = await createLead();
  const campaignId = await insertId('campaigns', { name: 'c', status, settings_json: js({}), created_at: t, updated_at: t });
  const clId = await insertId('campaign_leads', { campaign_id: campaignId, lead_id: lead.id, mailbox_id: mb.id, status: 'active', created_at: t, updated_at: t });
  const msgId = await insertId('outbound_messages', {
    msg_ref: `r${Math.random().toString(36).slice(2, 12)}`, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: clId,
    lead_id: lead.id, mailbox_id: mb.id, to_email: lead.email, status: 'queued', attempt, scheduled_at: t + 8 * 3600000,
    created_at: t, updated_at: t,
  });
  return { campaign: await db('campaigns').where({ id: campaignId }).first(), msgId };
}

test('saving a new schedule makes stale queued emails due now', async () => {
  await setupDb();
  const { campaign, msgId } = await fixture();
  await updateSettings(campaign, { schedule: { days: [1, 2, 3, 4, 5, 6, 7], windows: [{ start: '00:00', end: '23:59' }] } });
  const msg = await db('outbound_messages').where({ id: msgId }).first();
  assert.ok(Number(msg.scheduled_at) <= now(), 'message is due immediately; the dispatcher re-checks the window');
});

test('retries keep their back-off time', async () => {
  await setupDb();
  const { campaign, msgId } = await fixture({ attempt: 1 });
  await updateSettings(campaign, { track_opens: false });
  const msg = await db('outbound_messages').where({ id: msgId }).first();
  assert.ok(Number(msg.scheduled_at) > now() + 7 * 3600000);
});

test('resuming a paused campaign re-times its queued emails', async () => {
  await setupDb();
  const { campaign, msgId } = await fixture({ status: 'paused' });
  await setStatus(campaign, 'active');
  const msg = await db('outbound_messages').where({ id: msgId }).first();
  assert.ok(Number(msg.scheduled_at) <= now());
});

test.after(() => db.destroy());
