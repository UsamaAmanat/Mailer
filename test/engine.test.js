'use strict';
const { setupDb, createMailbox, createLead, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');
const { DateTime } = require('luxon');
const { now, js, insertId } = require('../src/db');
const engine = require('../src/modules/engine');
const { enrollLeads } = require('../src/services/enrollment');
const { setSetting, clearSettingsCache } = require('../src/services/settings');
const { isWithinWindow } = require('../src/lib/schedule');

const received = [];
let server;
let port;

const ALWAYS_OPEN = { days: [1, 2, 3, 4, 5, 6, 7], windows: [{ start: '00:00', end: '23:59' }], start_jitter_min: 0 };
const BASE_SETTINGS = { schedule: ALWAYS_OPEN, recipient_domain_daily_cap: 0, validation_policy: 'not_invalid', validate_before_send: false };

let seq = 0;
const uniq = () => `${Date.now().toString(36)}${++seq}`;

async function startSmtp() {
  server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    logger: false,
    onRcptTo(address, session, cb) {
      if (address.address.startsWith('bounce')) { const e = new Error('5.1.1 User unknown'); e.responseCode = 550; return cb(e); }
      if (address.address.startsWith('soft')) { const e = new Error('4.2.2 Mailbox full'); e.responseCode = 452; return cb(e); }
      cb();
    },
    onData(stream, session, cb) {
      simpleParser(stream).then((m) => { received.push(m); cb(); }).catch(cb);
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.server.address().port;
  engine.setTransportFactory(() => nodemailer.createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true }));
}

const sentTo = (email) => received.filter((m) => m.to && m.to.value.some((a) => a.address === email));

async function mailbox(over = {}) {
  return createMailbox({ email: `sam@m${uniq()}.test`, imap_last_sync_at: now(), ...over });
}

async function lead(over = {}) {
  return createLead({ email: `jane@l${uniq()}.test`, ...over });
}

/**
 * Create an active campaign with a linear (or custom-wired) sequence.
 * steps: [{ type, cfg, subject, body, variants:[{subject,body,weight}], key }]
 * wire(nodesByKey) may set yes/no/next ids for branching.
 */
async function campaign({ steps, settings = {}, mailboxes = [], wire = null }) {
  const t = now();
  const cid = await insertId('campaigns', {
    name: `C ${uniq()}`, status: 'active', settings_json: js({ ...BASE_SETTINGS, ...settings }), launched_at: t, created_at: t, updated_at: t,
  });
  const ids = [];
  const byKey = {};
  let stepNo = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const cfg = { ...(s.cfg || {}) };
    if (s.type === 'email') cfg.step_number = ++stepNo;
    const id = await insertId('sequence_nodes', {
      campaign_id: cid, type: s.type, name: s.key || null, config_json: js(cfg), position: i, is_root: i === 0 ? 1 : 0, created_at: t, updated_at: t,
    });
    ids.push(id);
    if (s.key) byKey[s.key] = id;
    if (s.type === 'email') {
      const variants = s.variants || [{ subject: s.subject ?? 'Hello {{first_name}}', body: s.body ?? 'Hi {{first_name}}, quick question.' }];
      for (const [k, v] of variants.entries()) {
        await insertId('step_variants', { node_id: id, label: 'ABCDE'[k], subject: v.subject, body: v.body, weight: v.weight ?? 1, is_active: 1, created_at: t, updated_at: t });
      }
    }
  }
  if (wire) await wire(byKey, ids);
  else for (let i = 0; i < ids.length - 1; i++) await db('sequence_nodes').where({ id: ids[i] }).update({ next_node_id: ids[i + 1] });
  for (const mb of mailboxes) await db('campaign_mailboxes').insert({ campaign_id: cid, mailbox_id: mb.id });
  return { id: cid, nodes: ids, byKey };
}

const tick = () => engine.runSendTick({ deadline: now() + 4000 });
const enrollment = (cid, leadId) => db('campaign_leads').where({ campaign_id: cid, lead_id: leadId }).first();

test('sending engine', async (t) => {
  await setupDb();
  await startSmtp();

  await t.test('sends step 1, then threads the follow-up (In-Reply-To, Re: subject, headers)', async () => {
    const mb = await mailbox();
    const l = await lead();
    const c = await campaign({
      mailboxes: [mb],
      steps: [
        { type: 'email', subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}' },
        { type: 'wait', cfg: { amount: 0, unit: 'minutes' } },
        { type: 'email', cfg: { thread_mode: 'reply' }, subject: '', body: 'Following up, {{first_name}}' },
      ],
    });
    await enrollLeads(c.id, [l.id]);
    await tick();
    let msgs = sentTo(l.email);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].subject, 'Hello Jane');
    assert.equal(msgs[0].headers.get('x-mailer'), undefined);
    const unsub = msgs[0].headerLines.find((hl) => hl.key === 'list-unsubscribe');
    assert.match(unsub.line.replace(/\r?\n\s+/g, ' '), /<mailto:sam@.*\?subject=unsubscribe>, <http[^>]*\/u\/[^>]+>/);
    assert.ok(msgs[0].headerLines.some((hl) => hl.key === 'list-unsubscribe-post' && /One-Click/.test(hl.line)));

    await tick();
    msgs = sentTo(l.email);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].subject, 'Re: Hello Jane');
    assert.equal(msgs[1].inReplyTo, msgs[0].messageId);
    assert.match(String(msgs[1].references), new RegExp(msgs[0].messageId.replace(/[<>.]/g, '.')));

    await tick();
    const cl = await enrollment(c.id, l.id);
    assert.equal(cl.status, 'completed');
    assert.equal(cl.steps_sent, 2);
    const events = await db('events').where({ campaign_lead_id: cl.id, type: 'sent' });
    assert.equal(events.length, 2);
  });

  await t.test('AT-1: a reply stops the sequence before the follow-up', async () => {
    const mb = await mailbox();
    const l = await lead();
    const c = await campaign({
      mailboxes: [mb],
      steps: [{ type: 'email' }, { type: 'wait', cfg: { amount: 0, unit: 'minutes' } }, { type: 'email', cfg: { thread_mode: 'reply' }, subject: '' }],
    });
    await enrollLeads(c.id, [l.id]);
    await tick();
    assert.equal(sentTo(l.email).length, 1);
    await db('campaign_leads').where({ campaign_id: c.id, lead_id: l.id }).update({ replied_at: now() });
    await tick();
    await tick();
    assert.equal(sentTo(l.email).length, 1);
    const cl = await enrollment(c.id, l.id);
    assert.equal(cl.status, 'replied');
  });

  await t.test('AT-5: mailbox daily limit and global hourly cap are never exceeded', async () => {
    const mb = await mailbox({ daily_limit: 3 });
    const leads = [];
    for (let i = 0; i < 10; i++) leads.push(await lead());
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }] });
    await enrollLeads(c.id, leads.map((x) => x.id));
    await tick();
    await tick();
    const sent = await db('outbound_messages').where({ campaign_id: c.id, status: 'sent' }).count({ n: '*' }).first();
    assert.equal(Number(sent.n), 3);

    const mb2 = await mailbox({ daily_limit: 100 });
    const leads2 = [];
    for (let i = 0; i < 8; i++) leads2.push(await lead());
    const c2 = await campaign({ mailboxes: [mb2], steps: [{ type: 'email' }] });
    const already = await db('outbound_messages').where('sent_at', '>=', now() - 3600000).whereIn('status', ['sent', 'sending', 'uncertain']).count({ n: '*' }).first();
    await setSetting('sending', { paused: false, global_hourly_cap: Number(already.n) + 2, global_daily_cap: 0, imap_stale_hours: 2 });
    clearSettingsCache();
    await enrollLeads(c2.id, leads2.map((x) => x.id));
    await tick();
    await tick();
    const sent2 = await db('outbound_messages').where({ campaign_id: c2.id, status: 'sent' }).count({ n: '*' }).first();
    assert.equal(Number(sent2.n), 2);
    await setSetting('sending', { paused: false, global_hourly_cap: 0, global_daily_cap: 0, imap_stale_hours: 2 });
    clearSettingsCache();
  });

  await t.test('AT-6: stale "sending" claims become uncertain and are never resent', async () => {
    const mb = await mailbox();
    const l = await lead();
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    const cl = await enrollment(c.id, l.id);
    await db('campaign_leads').where({ id: cl.id }).update({ status: 'active', current_node_id: c.nodes[0], next_run_at: now() });
    await insertId('outbound_messages', {
      msg_ref: `stale${uniq()}`, kind: 'campaign', campaign_id: c.id, campaign_lead_id: cl.id, lead_id: l.id, node_id: c.nodes[0],
      mailbox_id: mb.id, to_email: l.email, status: 'sending', claimed_at: now() - 20 * 60000, scheduled_at: now() - 20 * 60000,
      created_at: now(), updated_at: now(),
    });
    await engine.runMaintenance({ deadline: now() + 4000 });
    const rows = await db('outbound_messages').where({ campaign_lead_id: cl.id });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'uncertain');
    await tick();
    assert.equal(sentTo(l.email).length, 0);
    assert.equal((await db('outbound_messages').where({ campaign_lead_id: cl.id })).length, 1);
  });

  await t.test('sending window in the lead timezone is respected', async () => {
    const mb = await mailbox();
    const zone = 'Asia/Tokyo';
    const local = DateTime.now().setZone(zone);
    const startH = (local.hour + 2) % 24;
    const endH = Math.min(23, startH + 1);
    const pad = (n) => String(n).padStart(2, '0');
    const sched = { days: [1, 2, 3, 4, 5, 6, 7], windows: [{ start: `${pad(startH)}:00`, end: `${pad(endH)}:${endH === startH ? '30' : '00'}` }], start_jitter_min: 10 };
    const l = await lead({ timezone: zone });
    const c = await campaign({ mailboxes: [mb], settings: { schedule: sched }, steps: [{ type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    await tick();
    assert.equal(sentTo(l.email).length, 0);
    const msg = await db('outbound_messages').where({ campaign_id: c.id }).first();
    assert.equal(msg.status, 'queued');
    assert.ok(Number(msg.scheduled_at) > now());
    assert.ok(isWithinWindow(Number(msg.scheduled_at), sched, zone));
  });

  await t.test('condition branch: human open takes Yes; bot open waits, then No at window end', async () => {
    const mb = await mailbox();
    const human = await lead();
    const bot = await lead();
    const c = await campaign({
      mailboxes: [mb],
      steps: [
        { type: 'email', key: 'e1', subject: 'First' },
        { type: 'condition', key: 'cond', cfg: { kind: 'opened', window_amount: 1, window_unit: 'days', mode: 'immediate' } },
        { type: 'email', key: 'yes', subject: 'Yes branch' },
        { type: 'email', key: 'no', subject: 'No branch' },
      ],
      wire: async (k) => {
        await db('sequence_nodes').where({ id: k.e1 }).update({ next_node_id: k.cond });
        await db('sequence_nodes').where({ id: k.cond }).update({ yes_node_id: k.yes, no_node_id: k.no });
      },
    });
    await enrollLeads(c.id, [human.id, bot.id]);
    await tick();
    const clH = await enrollment(c.id, human.id);
    const clB = await enrollment(c.id, bot.id);
    await insertId('events', { type: 'open', campaign_lead_id: clH.id, lead_id: human.id, campaign_id: c.id, node_id: c.byKey.e1, occurred_at: now(), classification: 'human', created_at: now() });
    await insertId('events', { type: 'open', campaign_lead_id: clB.id, lead_id: bot.id, campaign_id: c.id, node_id: c.byKey.e1, occurred_at: now(), classification: 'probable_bot', created_at: now() });
    await tick();
    assert.deepEqual(sentTo(human.email).map((m) => m.subject), ['First', 'Yes branch']);
    assert.deepEqual(sentTo(bot.email).map((m) => m.subject), ['First']);
    const waiting = await enrollment(c.id, bot.id);
    assert.equal(waiting.status, 'waiting');
    assert.ok(Number(waiting.next_run_at) > now());

    await db('campaign_leads').where({ id: clB.id }).update({ node_entered_at: now() - 2 * 86400000, next_run_at: now() - 1000 });
    await tick();
    assert.deepEqual(sentTo(bot.email).map((m) => m.subject), ['First', 'No branch']);
  });

  await t.test('A/B: weighted assignment within tolerance and sticky per lead', async () => {
    const variants = [{ id: 1, weight: 3, is_active: 1 }, { id: 2, weight: 1, is_active: 1 }, { id: 3, weight: 5, is_active: 0 }];
    const node = { id: 99 };
    let a = 0;
    const N = 2000;
    for (let i = 0; i < N; i++) {
      const v = await engine.assignVariant({ id: -1, variant_json: null }, node, variants);
      assert.notEqual(v.id, 3, 'paused variant never assigned');
      if (v.id === 1) a++;
    }
    assert.ok(Math.abs(a / N - 0.75) < 0.05, `share of A was ${a / N}`);
    const enr = { id: -1, variant_json: null };
    const first = await engine.assignVariant(enr, node, variants);
    for (let i = 0; i < 20; i++) assert.equal((await engine.assignVariant(enr, node, variants)).id, first.id);
    assert.ok(engine.twoProportionConfidence(30, 100, 10, 100) > 0.99);
    assert.ok(engine.twoProportionConfidence(10, 100, 11, 100) < 0.5);
  });

  await t.test('hard bounce at RCPT stops the lead and suppresses the address', async () => {
    const mb = await mailbox();
    const l = await lead({ email: `bounce${uniq()}@x${uniq()}.test` });
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }, { type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    await tick();
    const msg = await db('outbound_messages').where({ campaign_id: c.id }).first();
    assert.equal(msg.status, 'failed');
    assert.equal(msg.bounce_type, 'hard');
    assert.equal((await enrollment(c.id, l.id)).status, 'bounced');
    assert.ok(await db('suppressions').where({ value: l.email }).first());
    assert.ok(await db('events').where({ outbound_message_id: msg.id, type: 'bounce' }).first());
  });

  await t.test('soft bounce is retried with backoff', async () => {
    const mb = await mailbox();
    const l = await lead({ email: `soft${uniq()}@x${uniq()}.test` });
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    const before = now();
    await tick();
    const msg = await db('outbound_messages').where({ campaign_id: c.id }).first();
    assert.equal(msg.status, 'queued');
    assert.equal(msg.attempt, 1);
    assert.ok(Number(msg.scheduled_at) >= before + 14 * 60000);
    assert.equal((await enrollment(c.id, l.id)).status, 'active');
  });

  await t.test('missing variable puts the enrollment in error and sends nothing', async () => {
    const mb = await mailbox();
    const l = await lead();
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email', body: 'About {{pain_point}}' }] });
    await enrollLeads(c.id, [l.id]);
    await tick();
    assert.equal(sentTo(l.email).length, 0);
    const cl = await enrollment(c.id, l.id);
    assert.equal(cl.status, 'error');
    assert.equal(cl.stop_reason, 'missing_variables');
    const msg = await db('outbound_messages').where({ campaign_id: c.id }).first();
    assert.equal(msg.status, 'cancelled');
  });

  await t.test('AT-11: per-lead step overrides replace the template only when filled', async () => {
    const mb = await mailbox();
    const withOverride = await lead({ content_json: js({ __step1_subject: 'Custom for {{first_name}}' }) });
    const plain = await lead();
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email', subject: 'Template subject' }] });
    await enrollLeads(c.id, [withOverride.id, plain.id]);
    await tick();
    assert.equal(sentTo(withOverride.email)[0].subject, 'Custom for Jane');
    assert.equal(sentTo(plain.email)[0].subject, 'Template subject');
  });

  await t.test('stale IMAP sync holds follow-ups but not first emails', async () => {
    const mb = await mailbox({ imap_last_sync_at: null });
    const l = await lead();
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }, { type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    await tick();
    await tick();
    assert.equal(sentTo(l.email).length, 1);
    const fu = await db('outbound_messages').where({ campaign_id: c.id, is_followup: 1 }).first();
    assert.equal(fu.status, 'queued');
  });

  await t.test('repeated connection errors auto-pause the mailbox', async () => {
    const mb = await mailbox();
    const l = await lead();
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }] });
    await enrollLeads(c.id, [l.id]);
    const prev = engine.setTransportFactory(() => ({
      sendMail: async () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNECTION'; throw e; },
      close() {},
    }));
    try {
      for (let i = 0; i < 3; i++) {
        await db('mailboxes').where({ id: mb.id }).update({ next_send_at: null });
        await tick();
      }
    } finally {
      engine.setTransportFactory(prev);
    }
    const m = await db('mailboxes').where({ id: mb.id }).first();
    assert.equal(m.status, 'error');
    assert.equal(m.consecutive_failures, 3);
    const msg = await db('outbound_messages').where({ campaign_id: c.id }).first();
    assert.equal(msg.status, 'queued');
    assert.equal(msg.attempt, 0);
  });

  await t.test('forecast and test send', async () => {
    const mb = await mailbox({ daily_limit: 5 });
    const leads = [];
    for (let i = 0; i < 12; i++) leads.push(await lead());
    const c = await campaign({ mailboxes: [mb], steps: [{ type: 'email' }, { type: 'wait', cfg: { amount: 2, unit: 'days', business_days: false } }, { type: 'email' }] });
    await enrollLeads(c.id, leads.map((x) => x.id));
    const fc = await engine.forecastCampaign(c.id, { days: 7 });
    assert.equal(fc.length, 7);
    assert.ok(fc.every((d) => d.total <= 5));
    assert.equal(fc.reduce((s, d) => s + d.newLeads, 0), 12);
    assert.ok(fc.some((d) => d.followups > 0));

    const r = await engine.sendTest({ campaignId: c.id, nodeId: c.nodes[0], to: 'qa@example.test' });
    assert.equal(r.ok, true, r.error);
    const got = sentTo('qa@example.test');
    assert.equal(got.length, 1);
    assert.match(got[0].subject, /^\[Test\] /);
    const row = await db('outbound_messages').where({ kind: 'test' }).first();
    assert.equal(row.status, 'sent');
  });

  await new Promise((r) => server.close(r));
  await db.destroy();
});
