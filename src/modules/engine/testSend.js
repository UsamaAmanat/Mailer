'use strict';
/**
 * Test sends (FR-TPL-9): render a step/variant for a lead and send it to any
 * address immediately. Stored as kind 'test' so it never counts in stats, and
 * rendered in preview mode so its unsubscribe link cannot unsubscribe the lead.
 */
const { db, now, insertId } = require('../../db');
const { randomAlnum } = require('../../lib/crypto');
const { isValidEmail, domainOf } = require('../../lib/email');
const { campaignSettings, nodeConfig } = require('../../services/campaignSettings');
const { renderMessage, prepareRenderContext } = require('../../services/render');
const { describeError } = require('../../services/mail');
const { TickContext } = require('./context');

const SAMPLE_LEAD = {
  id: 0, email: 'jane.doe@example.com', first_name: 'Jane', last_name: 'Doe', company: 'Example Inc',
  title: 'Head of Operations', website: 'example.com', city: 'London', country: 'GB', timezone: null,
  custom_json: '{}', content_json: '{}',
};

async function pickMailbox(campaignId) {
  const inCampaign = await db('mailboxes as m').join('campaign_mailboxes as cm', 'cm.mailbox_id', 'm.id')
    .where('cm.campaign_id', campaignId).whereNotIn('m.status', ['disabled', 'error'])
    .orderByRaw("case when m.status = 'active' then 0 else 1 end").select('m.*').first();
  return inCampaign || db('mailboxes').where({ status: 'active' }).first();
}

/**
 * @param {{campaignId:number,nodeId:number,variantId?:number,leadId?:number,to:string,userId?:number}} a
 * @returns {Promise<{ok:boolean, error?:string, subject?:string}>}
 */
async function sendTest({ campaignId, nodeId, variantId = null, leadId = null, to, userId = null }) {
  if (!isValidEmail(to)) return { ok: false, error: 'Enter a valid recipient address.' };
  const campaign = await db('campaigns').where({ id: campaignId }).first();
  const node = await db('sequence_nodes').where({ id: nodeId, campaign_id: campaignId, type: 'email' }).first();
  if (!campaign || !node) return { ok: false, error: 'Step not found.' };
  const variant = variantId
    ? await db('step_variants').where({ id: variantId, node_id: nodeId }).first()
    : await db('step_variants').where({ node_id: nodeId }).orderBy('is_active', 'desc').orderBy('id').first();
  if (!variant) return { ok: false, error: 'This step has no content yet.' };
  const lead = (leadId && await db('leads').where({ id: leadId }).first())
    || await db('leads as l').join('campaign_leads as cl', 'cl.lead_id', 'l.id').where('cl.campaign_id', campaignId).select('l.*').first()
    || SAMPLE_LEAD;
  const mailbox = await pickMailbox(campaignId);
  if (!mailbox) return { ok: false, error: 'No usable mailbox. Connect a mailbox first.' };

  const msgRef = randomAlnum(16);
  const r = renderMessage({
    lead, mailbox, settings: campaignSettings(campaign), nodeCfg: nodeConfig(node), variant, nodeId: node.id,
    msgRef, ctx: await prepareRenderContext(mailbox), previousSubject: 'Previous subject', preview: true,
  });
  const subject = `[Test] ${r.subject || '(no subject)'}`;
  const t = now();
  const messageId = `<${randomAlnum(20)}.${msgRef}@${domainOf(mailbox.email)}>`;
  const id = await insertId('outbound_messages', {
    msg_ref: msgRef, kind: 'test', campaign_id: campaignId, node_id: nodeId, variant_id: variant.id,
    lead_id: lead.id || null, mailbox_id: mailbox.id, user_id: userId, to_email: to, status: 'sending', claimed_at: t,
    subject, body_html: r.html, body_text: r.text, message_id_header: messageId, scheduled_at: t, created_at: t, updated_at: t,
  });

  const ctx = new TickContext(t);
  try {
    const info = await ctx.transport(mailbox).sendMail({
      from: { name: mailbox.display_name || '', address: mailbox.email }, to, subject, text: r.text,
      html: r.html || undefined, messageId, xMailer: false,
    });
    await db('outbound_messages').where({ id }).update({ status: 'sent', sent_at: now(), smtp_response: String(info.response || '').slice(0, 1000), updated_at: now() });
    const note = r.missing.length ? ` (missing variables rendered empty: ${r.missing.join(', ')})` : '';
    return { ok: true, subject: subject + note };
  } catch (err) {
    const error = describeError(err);
    await db('outbound_messages').where({ id }).update({ status: 'failed', error, updated_at: now() });
    return { ok: false, error };
  } finally {
    ctx.close();
  }
}

module.exports = { sendTest, SAMPLE_LEAD };
