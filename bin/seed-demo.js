#!/usr/bin/env node
'use strict';
/**
 * Seeds realistic demo data for local exploration of the UI:
 *   node bin/seed-demo.js            (refuses to run in production)
 *
 * Creates (if missing) an admin demo@example.com / demo-password-123, two demo
 * mailboxes (fake SMTP hosts, so nothing is ever sent), 240 leads, a paused
 * 3-step campaign with A/B variants, 30 days of sent messages, opens, clicks,
 * replies (categorized) and inbox threads.
 */
const bcrypt = require('bcryptjs');
const config = require('../src/config');
const { db, now, js, insertId } = require('../src/db');
const { encrypt, randomAlnum } = require('../src/lib/crypto');

if (config.isProd && !process.argv.includes('--force')) {
  console.error('Refusing to seed demo data in production (use --force if you really mean it).');
  process.exit(1);
}

const FIRST = ['Jane', 'Omar', 'Liam', 'Sofia', 'Noah', 'Aisha', 'Lucas', 'Mia', 'Ethan', 'Zara', 'Mateo', 'Chloe', 'Ivan', 'Priya', 'Leo', 'Hana'];
const LAST = ['Doe', 'Khan', 'Smith', 'Garcia', 'Müller', 'Rossi', 'Tanaka', 'Silva', 'Nguyen', 'Brown', 'Ali', 'Kowalski'];
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Vandelay', 'Stark Labs', 'Wayne Tech', 'Wonka', 'Soylent', 'Tyrell', 'Cyberdyne', 'Aperture', 'Monarch', 'Pied Piper'];
const TITLES = ['Head of Ops', 'CTO', 'VP Sales', 'Founder', 'Marketing Lead', 'COO', 'Growth Manager'];
const COUNTRIES = [['US', 'America/New_York'], ['GB', 'Europe/London'], ['DE', 'Europe/Berlin'], ['AE', 'Asia/Dubai'], ['US', 'America/Los_Angeles'], ['AU', 'Australia/Sydney']];
const REPLIES = [
  ['interested', 'Sounds interesting — can you send more info on pricing?'],
  ['meeting', 'Happy to chat. Are you free Thursday afternoon? Send me a calendar link.'],
  ['not_interested', 'Thanks, but we are not interested at the moment.'],
  ['not_now', 'Not right now — maybe reach out next quarter.'],
  ['wrong_person', "I'm not the right person, you should contact our ops lead."],
  ['ooo', 'I am out of the office until Monday with limited access to email.'],
];

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const DAY = 86400000;

async function ensureAdmin() {
  let u = await db('users').where({ role: 'admin' }).first();
  if (u) return u;
  const t = now();
  const id = await insertId('users', {
    email: 'demo@example.com', name: 'Demo Admin', role: 'admin', is_owner: 1, is_active: 1,
    password_hash: await bcrypt.hash('demo-password-123', 12), created_at: t, updated_at: t,
  });
  console.log('Created admin: demo@example.com / demo-password-123');
  u = await db('users').where({ id }).first();
  return u;
}

async function ensureMailboxes(userId) {
  const t = now();
  const out = [];
  for (const [email, name] of [['alex@outreach-demo.test', 'Alex Morgan'], ['sam@outreach-demo.test', 'Sam Lee']]) {
    await db('domains').insert({ name: 'outreach-demo.test', dkim_selector: 'x', created_at: t, updated_at: t }).onConflict('name').ignore();
    const domain = await db('domains').where({ name: 'outreach-demo.test' }).first();
    let mb = await db('mailboxes').where({ email }).first();
    if (!mb) {
      const id = await insertId('mailboxes', {
        domain_id: domain.id, email, display_name: name, provider: 'directadmin',
        smtp_host: 'mail.outreach-demo.test', smtp_port: 465, smtp_secure: 1, smtp_user: email, smtp_pass_enc: encrypt('demo'),
        imap_host: 'mail.outreach-demo.test', imap_port: 993, imap_secure: 1, imap_user: email, imap_pass_enc: encrypt('demo'),
        status: 'paused', daily_limit: 40, min_gap_s: 90, max_gap_s: 240, timezone: 'UTC',
        signature_text: `${name}\nOutreach Demo Ltd`, ramp_started_at: t - 40 * DAY,
        imap_last_sync_at: t, last_error: 'Demo mailbox: fake host, sending disabled.', created_by: userId, created_at: t - 40 * DAY, updated_at: t,
      });
      mb = await db('mailboxes').where({ id }).first();
    }
    out.push(mb);
  }
  return out;
}

async function seedLeads(userId) {
  const t = now();
  const rows = [];
  for (let i = 0; i < 240; i++) {
    const first = pick(FIRST);
    const last = pick(LAST);
    const company = pick(COMPANIES);
    const [country, tz] = pick(COUNTRIES);
    const email = `${first}.${last}.${i}@${company.toLowerCase().replace(/\s+/g, '')}.test`.toLowerCase().replace(/ü/g, 'u');
    rows.push({
      email, email_domain: email.split('@')[1], first_name: first, last_name: last, company, title: pick(TITLES),
      country, timezone: tz, timezone_source: 'country', website: `${company.toLowerCase().replace(/\s+/g, '')}.test`,
      custom_json: js({ industry: pick(['SaaS', 'Logistics', 'Fintech', 'Retail']), pain_point: pick(['manual invoicing', 'slow onboarding', 'churn']) }),
      content_json: js({ icebreaker: `{Loved|Enjoyed} ${company}'s recent update` }),
      validation_status: Math.random() < 0.9 ? 'valid' : 'risky', owner_user_id: userId, created_at: t - 35 * DAY, updated_at: t,
    });
  }
  for (let i = 0; i < rows.length; i += 100) await db('leads').insert(rows.slice(i, i + 100)).onConflict('email').ignore();
  for (const [key, label, kind] of [['industry', 'Industry', 'custom'], ['pain_point', 'Pain point', 'custom'], ['icebreaker', 'Icebreaker', 'content']]) {
    await db('lead_fields').insert({ key, label, kind, created_at: t, updated_at: t }).onConflict('key').ignore();
  }
  const leads = await db('leads').where('email', 'like', '%.test').limit(240);
  for (const l of leads.slice(0, 80)) await db('lead_tags').insert({ lead_id: l.id, tag: 'q4-list' }).onConflict(['lead_id', 'tag']).ignore();
  return leads;
}

async function seedCampaign(userId, mailboxes, leads) {
  const t = now();
  const existing = await db('campaigns').where({ name: 'Demo: Ops leaders Q4' }).first();
  if (existing) return existing;
  const campaignId = await insertId('campaigns', {
    owner_user_id: userId, name: 'Demo: Ops leaders Q4', description: 'Seeded demo campaign (paused — demo mailboxes cannot send).',
    status: 'paused', settings_json: js({ timezone: 'UTC', track_opens: true, track_clicks: true }),
    launched_at: t - 30 * DAY, created_at: t - 31 * DAY, updated_at: t,
  });
  for (const mb of mailboxes) await db('campaign_mailboxes').insert({ campaign_id: campaignId, mailbox_id: mb.id });

  const mk = (type, config, extra = {}) => insertId('sequence_nodes', { campaign_id: campaignId, type, config_json: js(config), created_at: t, updated_at: t, ...extra });
  const n5 = await mk('email', { step_number: 3, thread_mode: 'reply', body_format: 'html' }, { position: 5 });
  const n4 = await mk('wait', { amount: 4, unit: 'days', business_days: true }, { position: 4, next_node_id: n5 });
  const n3 = await mk('email', { step_number: 2, thread_mode: 'reply', body_format: 'html' }, { position: 3, next_node_id: n4 });
  const n2 = await mk('wait', { amount: 3, unit: 'days', business_days: true }, { position: 2, next_node_id: n3 });
  const n1 = await mk('email', { step_number: 1, thread_mode: 'new', body_format: 'html' }, { position: 1, is_root: 1, next_node_id: n2 });

  const variants = {};
  const v = async (nodeId, label, subject, body) => {
    const id = await insertId('step_variants', { node_id: nodeId, label, subject, body, weight: 1, is_active: 1, created_at: t, updated_at: t });
    (variants[nodeId] = variants[nodeId] || []).push(id);
  };
  await v(n1, 'A', 'Quick question about {{company}}', '{Hi|Hello} {{first_name | "there"}},\n\n{{icebreaker}}. Teams like {{company}} often struggle with {{pain_point}}.\n\nWorth a 15-minute chat next week?\n\n{{unsubscribe_link}}');
  await v(n1, 'B', '{{first_name}}, idea for {{company}}', 'Hey {{first_name | "there"}},\n\nNoticed {{company}} is growing fast — we help ops teams cut {{pain_point}} time in half.\n\nOpen to a quick call?\n\n{{unsubscribe_link}}');
  await v(n3, 'A', '', 'Following up, {{first_name | "there"}} — did you get a chance to look at my last note?');
  await v(n5, 'A', '', 'Last note from me — should I close the loop or reach out to someone else at {{company}}?');

  const steps = [[n1, 0], [n3, 3], [n5, 7]];
  let enrollIdx = 0;
  for (const lead of leads.slice(0, 200)) {
    const mb = mailboxes[enrollIdx++ % mailboxes.length];
    const start = t - Math.floor(Math.random() * 24 + 6) * DAY;
    const reply = Math.random() < 0.11 ? pick(REPLIES) : null;
    const bounced = !reply && Math.random() < 0.025;
    const replyAfterStep = reply ? Math.floor(Math.random() * 3) : -1;
    const clId = await insertId('campaign_leads', {
      campaign_id: campaignId, lead_id: lead.id, mailbox_id: mb.id, status: 'active', enrolled_at: start, created_at: start, updated_at: t,
    });
    let lastSent = null;
    let threadSubject = null;
    let sentCount = 0;
    for (let s = 0; s < steps.length; s++) {
      const [nodeId, offset] = steps[s];
      const sentAt = start + offset * DAY + Math.floor(Math.random() * 6 * 3600000);
      if (sentAt > t) break;
      const variantList = variants[nodeId];
      const variantId = variantList[Math.floor(Math.random() * variantList.length)];
      const subj = s === 0 ? `Quick question about ${lead.company}` : `Re: ${threadSubject}`;
      if (s === 0) threadSubject = subj.replace(/^Re: /, '');
      const msgRef = randomAlnum(16);
      const omId = await insertId('outbound_messages', {
        msg_ref: msgRef, kind: 'campaign', campaign_id: campaignId, campaign_lead_id: clId, lead_id: lead.id, node_id: nodeId,
        variant_id: variantId, mailbox_id: mb.id, to_email: lead.email, status: bounced && s === 0 ? 'failed' : 'sent', is_followup: s > 0 ? 1 : 0,
        scheduled_at: sentAt, sent_at: sentAt, attempt: 1, message_id_header: `<${randomAlnum(20)}.${msgRef}@outreach-demo.test>`,
        subject: subj, body_text: 'Demo message body', bounce_type: bounced && s === 0 ? 'hard' : null, bounced_at: bounced && s === 0 ? sentAt : null,
        track_opens: 1, track_clicks: 1, created_at: sentAt, updated_at: sentAt,
      });
      await db('events').insert({ type: 'sent', outbound_message_id: omId, campaign_lead_id: clId, lead_id: lead.id, campaign_id: campaignId, node_id: nodeId, variant_id: variantId, mailbox_id: mb.id, occurred_at: sentAt, created_at: sentAt });
      sentCount++;
      lastSent = sentAt;
      if (bounced && s === 0) {
        await db('events').insert({ type: 'bounce', outbound_message_id: omId, campaign_lead_id: clId, lead_id: lead.id, campaign_id: campaignId, node_id: nodeId, variant_id: variantId, mailbox_id: mb.id, occurred_at: sentAt + 60000, created_at: t });
        await db('campaign_leads').where({ id: clId }).update({ status: 'bounced', stop_reason: 'hard_bounce', completed_at: sentAt });
        await db('suppressions').insert({ value: lead.email, type: 'email', reason: 'hard_bounce', source: 'demo', created_at: t }).onConflict('value').ignore();
        break;
      }
      if (Math.random() < 0.45) {
        const at = sentAt + Math.floor(Math.random() * 20 * 3600000);
        const proxy = Math.random() < 0.3;
        await db('events').insert({ type: 'open', outbound_message_id: omId, campaign_lead_id: clId, lead_id: lead.id, campaign_id: campaignId, node_id: nodeId, variant_id: variantId, mailbox_id: mb.id, occurred_at: at, classification: proxy ? 'proxy' : 'human', created_at: t });
        if (!proxy) await db('outbound_messages').where({ id: omId }).update({ opened_at: at });
        if (Math.random() < 0.18) {
          await db('events').insert({ type: 'click', outbound_message_id: omId, campaign_lead_id: clId, lead_id: lead.id, campaign_id: campaignId, node_id: nodeId, variant_id: variantId, mailbox_id: mb.id, occurred_at: at + 30000, classification: 'human', meta_json: js({ url: 'https://example.com', idx: 0 }), created_at: t });
          await db('outbound_messages').where({ id: omId }).update({ clicked_at: at + 30000 });
        }
      }
      if (s === replyAfterStep) {
        const at = sentAt + Math.floor(Math.random() * 30 * 3600000) + 3600000;
        if (at > t) break;
        const [category, text] = reply;
        const kind = category === 'ooo' ? 'ooo' : 'reply';
        const threadId = await insertId('threads', {
          lead_id: lead.id, mailbox_id: mb.id, campaign_id: campaignId, campaign_lead_id: clId, subject: `Re: ${threadSubject}`,
          snippet: text, from_email: lead.email, from_name: `${lead.first_name} ${lead.last_name}`, last_message_at: at, last_inbound_at: at,
          category, category_source: 'rule', status: Math.random() < 0.5 ? 'unread' : 'read', message_count: 1, created_at: at, updated_at: at,
        });
        await insertId('inbound_messages', {
          mailbox_id: mb.id, thread_id: threadId, lead_id: lead.id, campaign_lead_id: clId, outbound_message_id: omId, folder: 'INBOX',
          uidvalidity: 'demo', uid: omId, message_id_header: `<${randomAlnum(18)}@${lead.email_domain}>`, from_email: lead.email,
          from_name: `${lead.first_name} ${lead.last_name}`, to_email: mb.email, subject: `Re: ${threadSubject}`, text_body: text, reply_text: text,
          kind, category, category_confidence: 80, category_source: 'rule', match_confidence: 'high', received_at: at, created_at: at,
        });
        await db('events').insert({ type: kind === 'ooo' ? 'ooo' : 'reply', outbound_message_id: omId, campaign_lead_id: clId, lead_id: lead.id, campaign_id: campaignId, node_id: nodeId, variant_id: variantId, mailbox_id: mb.id, occurred_at: at, meta_json: js({ category, first: true }), created_at: t });
        if (kind === 'reply') {
          await db('outbound_messages').where({ id: omId }).update({ replied_at: at });
          await db('campaign_leads').where({ id: clId }).update({
            status: category === 'meeting' ? 'meeting_booked' : 'replied', replied_at: at, reply_category: category, stop_reason: 'reply', completed_at: at,
          });
          break;
        }
      }
    }
    const cl = await db('campaign_leads').where({ id: clId }).first();
    if (cl.status === 'active') {
      await db('campaign_leads').where({ id: clId }).update({
        steps_sent: sentCount, last_sent_at: lastSent, first_sent_at: start, thread_subject: threadSubject,
        status: sentCount >= 3 ? 'completed' : 'waiting', next_run_at: sentCount >= 3 ? null : t + DAY,
        completed_at: sentCount >= 3 ? lastSent : null, current_node_id: sentCount >= 3 ? null : steps[Math.min(sentCount, 2)][0],
      });
    } else {
      await db('campaign_leads').where({ id: clId }).update({ steps_sent: sentCount, last_sent_at: lastSent, first_sent_at: start, thread_subject: threadSubject });
    }
  }
  for (const lead of leads.slice(200, 230)) {
    await db('campaign_leads').insert({ campaign_id: campaignId, lead_id: lead.id, status: 'pending', next_run_at: t, enrolled_at: t, created_at: t, updated_at: t }).onConflict(['campaign_id', 'lead_id']).ignore();
  }
  return db('campaigns').where({ id: campaignId }).first();
}

(async () => {
  try {
    await db.migrate.latest();
    const admin = await ensureAdmin();
    const mailboxes = await ensureMailboxes(admin.id);
    const leads = await seedLeads(admin.id);
    const campaign = await seedCampaign(admin.id, mailboxes, leads);
    try {
      const { runRollup } = require('../src/modules/reports/rollup');
      if (typeof runRollup === 'function') await runRollup({ deadline: Date.now() + 60000, days: 40 });
    } catch { /* reports module not installed */ }
    console.log(`Demo data ready: ${leads.length} leads, campaign "${campaign.name}" (#${campaign.id}), ${mailboxes.length} demo mailboxes.`);
  } catch (err) {
    console.error('Seeding failed:', err);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
})();
