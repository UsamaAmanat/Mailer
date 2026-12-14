'use strict';
/**
 * Inbox placement tests (FR-IPT-*) and live authentication tests (FR-HC-2).
 * A test sends one message per seed account (Message-ID contains the test token), then
 * collects over IMAP: which folder it landed in (Gmail categories via X-GM-RAW) and the
 * receiver's Authentication-Results header. Also learns the real sending IP from Received.
 */
const net = require('net');
const { db, now, j, js, insertId } = require('../../db');
const log = require('../../lib/logger')('worker:placement');
const { randomAlnum } = require('../../lib/crypto');
const { createSmtpTransport, createImapClient, findSpecialFolders, describeError } = require('../../services/mail');
const { enqueue } = require('../../services/jobs');
const { campaignSettings, nodeConfig } = require('../../services/campaignSettings');
const { prepareRenderContext, renderMessage } = require('../../services/render');

const COLLECT_DELAY_MS = 3 * 60000;
const RETRY_MS = 5 * 60000;
const GIVE_UP_MS = 60 * 60000;

const DEFAULT_SUBJECT = 'Quick question about next week';
const DEFAULT_BODY = 'Hi there,\n\nHope your week is going well. Would you have 15 minutes next week to compare notes on the project?\n\nThanks,\n{{sender_first_name}}';

/** Seed accounts usable for placement tests. */
function placementSeeds() {
  return db('seed_accounts').where({ is_active: 1 }).whereIn('purpose', ['placement', 'both']);
}

/**
 * Create a placement test and queue it.
 * @param {{mailboxId:number, campaignId?:number, nodeId?:number, subject?:string, body?:string, userId?:number, kind?:'placement'|'auth'}} a
 * @returns {Promise<number>} test id
 */
async function createPlacementTest({ mailboxId, campaignId = null, nodeId = null, subject = '', body = '', userId = null, kind = 'placement' }) {
  const seeds = await placementSeeds();
  if (!seeds.length) throw Object.assign(new Error('Add at least one seed account (purpose: placement) first.'), { status: 422, expose: true });
  const mb = await db('mailboxes').where({ id: mailboxId }).first();
  if (!mb) throw Object.assign(new Error('Mailbox not found.'), { status: 404, expose: true });
  const t = now();
  const id = await insertId('placement_tests', {
    mailbox_id: mailboxId, campaign_id: campaignId || null, node_id: nodeId || null, token: randomAlnum(16).toLowerCase(),
    status: 'queued', subject: subject || null, summary_json: js({ kind, content: { subject: subject || DEFAULT_SUBJECT, body: body || DEFAULT_BODY } }),
    created_by: userId, created_at: t,
  });
  await enqueue('placement.send', { testId: id });
  return id;
}

async function sampleLead(campaignId) {
  if (campaignId) {
    const cl = await db('campaign_leads').where({ campaign_id: campaignId }).orderBy('id').first();
    if (cl) return db('leads').where({ id: cl.lead_id }).first();
  }
  return { id: 0, email: 'sample@example.com', first_name: 'Alex', last_name: 'Sample', company: 'Example Co', custom_json: '{}', content_json: '{}' };
}

/** Render the test content (campaign step or custom text). */
async function testContent(test, mailbox) {
  const summary = j(test.summary_json, {});
  if (test.node_id) {
    const node = await db('sequence_nodes').where({ id: test.node_id }).first();
    const campaign = node ? await db('campaigns').where({ id: node.campaign_id }).first() : null;
    const variant = node ? await db('step_variants').where({ node_id: node.id, is_active: 1 }).orderBy('id').first() : null;
    if (node && campaign && variant) {
      const ctx = await prepareRenderContext(mailbox);
      const out = renderMessage({
        lead: await sampleLead(campaign.id), mailbox, settings: campaignSettings(campaign), nodeCfg: nodeConfig(node),
        variant, nodeId: node.id, msgRef: 'preview', ctx, preview: true,
      });
      return { subject: out.subject || DEFAULT_SUBJECT, text: out.text, html: out.html };
    }
  }
  const c = summary.content || {};
  const sender = String(mailbox.display_name || '').split(/\s+/)[0] || '';
  const fillVars = (s) => String(s || '').replace(/\{\{\s*sender_first_name\s*\}\}/g, sender).replace(/\{\{\s*sender_name\s*\}\}/g, mailbox.display_name || '');
  return { subject: fillVars(c.subject || DEFAULT_SUBJECT), text: fillVars(c.body || DEFAULT_BODY), html: null };
}

/** Job: send a placement test to all seeds. */
async function sendPlacementJob({ testId } = {}) {
  const test = await db('placement_tests').where({ id: testId }).first();
  if (!test || test.status !== 'queued') return { skipped: true };
  const mailbox = await db('mailboxes').where({ id: test.mailbox_id }).first();
  const seeds = await placementSeeds();
  const fail = async (msg) => {
    await db('placement_tests').where({ id: testId }).update({ status: 'failed', error: msg, finished_at: now() });
    return { failed: msg };
  };
  if (!mailbox) return fail('Mailbox no longer exists.');
  if (!seeds.length) return fail('No active placement seed accounts.');
  const content = await testContent(test, mailbox);
  const domain = mailbox.email.split('@')[1];
  const transport = createSmtpTransport(mailbox);
  const errors = [];
  let sent = 0;
  try {
    for (const s of seeds) {
      const messageId = `<pt.${test.token}.${s.id}@${domain}>`;
      try {
        await transport.sendMail({
          from: { name: mailbox.display_name || '', address: mailbox.email }, to: s.email, subject: content.subject,
          text: content.text, html: content.html || undefined, messageId,
        });
        const t = now();
        await insertId('placement_results', { test_id: test.id, seed_id: s.id, provider: s.provider, folder: null });
        await insertId('outbound_messages', {
          msg_ref: randomAlnum(20), kind: 'placement', mailbox_id: mailbox.id, to_email: s.email, status: 'sent', sent_at: t, scheduled_at: t,
          attempt: 1, message_id_header: messageId, subject: content.subject, body_text: content.text, created_at: t, updated_at: t,
        });
        sent++;
      } catch (err) {
        errors.push(`${s.email}: ${describeError(err)}`);
      }
    }
  } finally {
    transport.close();
  }
  if (!sent) return fail(errors.join('; ') || 'Nothing was sent.');
  const summary = { ...j(test.summary_json, {}), send_errors: errors, rendered_subject: content.subject };
  await db('placement_tests').where({ id: testId }).update({ status: 'sent', subject: content.subject, started_at: now(), summary_json: js(summary) });
  await enqueue('placement.collect', { testId }, { runAt: now() + COLLECT_DELAY_MS, maxAttempts: 2 });
  return { sent, errors: errors.length };
}

/** Parse spf/dkim/dmarc verdicts from Authentication-Results headers. */
function parseAuthResults(headerText) {
  const out = {};
  const text = String(headerText || '');
  for (const key of ['spf', 'dkim', 'dmarc']) {
    const m = new RegExp(`\\b${key}=([a-z]+)`, 'i').exec(text);
    if (m) out[key] = m[1].toLowerCase();
  }
  return out;
}

function isPublicIPv4(ip) {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return false;
  return true;
}

/** Extract the connecting IP recorded by the receiving server (top-most Received with a public IPv4). */
function senderIpFromReceived(headerText) {
  const blocks = String(headerText || '').split(/\r?\n(?=received:)/i).filter((b) => /^received:/i.test(b.trim()));
  for (const b of blocks) {
    const ips = [...b.matchAll(/\[(\d{1,3}(?:\.\d{1,3}){3})\]/g)].map((m) => m[1]);
    const ip = ips.find(isPublicIPv4);
    if (ip) return ip;
  }
  return null;
}

async function searchIn(client, folder, needle) {
  let lock;
  try { lock = await client.getMailboxLock(folder); } catch { return null; }
  try {
    const uids = await client.search({ header: { 'message-id': needle } }, { uid: true });
    if (!uids || !uids.length) return null;
    const msg = await client.fetchOne(uids[0], { headers: ['authentication-results', 'arc-authentication-results', 'received'] }, { uid: true });
    let category = null;
    if (folder === 'INBOX') {
      for (const cat of ['promotions', 'updates', 'social']) {
        try {
          const hit = await client.search({ gmraw: `rfc822msgid:${needle.replace(/[<>]/g, '')} category:${cat}` }, { uid: true });
          if (hit && hit.length) { category = cat === 'social' ? 'promotions' : cat; break; }
        } catch { break; } // not Gmail
      }
    }
    return { uid: uids[0], headers: msg?.headers ? msg.headers.toString('utf8') : '', category };
  } finally {
    lock.release();
  }
}

/** Job: collect placement results; re-queues itself until all seeds report or 60 min pass. */
async function collectPlacementJob({ testId } = {}) {
  const test = await db('placement_tests').where({ id: testId }).first();
  if (!test || !['sent', 'collecting'].includes(test.status)) return { skipped: true };
  const pending = await db('placement_results').where({ test_id: testId }).whereNull('folder');
  const mailbox = await db('mailboxes').where({ id: test.mailbox_id }).first();
  let learnedIp = null;
  for (const r of pending) {
    const seed = await db('seed_accounts').where({ id: r.seed_id }).first();
    if (!seed) continue;
    const client = createImapClient(seed);
    try {
      await client.connect();
      const special = await findSpecialFolders(client);
      const needle = `pt.${test.token}.${seed.id}@`;
      let found = await searchIn(client, 'INBOX', needle);
      let folder = found ? (found.category || 'inbox') : null;
      if (!found && special.junk) {
        found = await searchIn(client, special.junk, needle);
        if (found) folder = 'spam';
      }
      if (found) {
        const auth = parseAuthResults(found.headers);
        const ip = senderIpFromReceived(found.headers);
        if (ip) { auth.ip = ip; learnedIp = learnedIp || ip; }
        await db('placement_results').where({ id: r.id }).update({ folder, auth_json: js(auth), found_at: now() });
      }
      await client.logout();
    } catch (err) {
      try { client.close(); } catch { /* ignore */ }
      await db('seed_accounts').where({ id: seed.id }).update({ last_error: `Placement: ${describeError(err)}`.slice(0, 1000), updated_at: now() });
      log.warn({ seed: seed.email, err: err.message }, 'placement collect failed');
    }
  }
  if (learnedIp && mailbox?.domain_id) {
    await db('domains').where({ id: mailbox.domain_id }).whereNull('sending_ip').update({ sending_ip: learnedIp, updated_at: now() });
  }
  const left = await db('placement_results').where({ test_id: testId }).whereNull('folder').count({ n: '*' }).first();
  const expired = now() - Number(test.started_at || test.created_at) > GIVE_UP_MS;
  if (Number(left.n) > 0 && !expired) {
    await db('placement_tests').where({ id: testId }).update({ status: 'collecting' });
    await enqueue('placement.collect', { testId }, { runAt: now() + RETRY_MS, maxAttempts: 2 });
    return { pending: Number(left.n) };
  }
  await db('placement_results').where({ test_id: testId }).whereNull('folder').update({ folder: 'missing' });
  const summary = await summarize(testId);
  await db('placement_tests').where({ id: testId }).update({ status: 'done', finished_at: now(), summary_json: js({ ...j(test.summary_json, {}), ...summary }) });
  return summary;
}

/** Count results per folder. */
async function summarize(testId) {
  const rows = await db('placement_results').where({ test_id: testId }).select('folder').count({ n: '*' }).groupBy('folder');
  const counts = { inbox: 0, promotions: 0, updates: 0, spam: 0, missing: 0 };
  let total = 0;
  for (const r of rows) { counts[r.folder || 'missing'] = (counts[r.folder || 'missing'] || 0) + Number(r.n); total += Number(r.n); }
  return { counts, total };
}

module.exports = {
  createPlacementTest, sendPlacementJob, collectPlacementJob, parseAuthResults, senderIpFromReceived, summarize, DEFAULT_SUBJECT, DEFAULT_BODY,
};
