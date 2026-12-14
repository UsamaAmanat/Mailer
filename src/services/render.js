'use strict';
/**
 * Renders a campaign email for one lead (SRS §4.4 rendering order) and applies
 * tracking (§4.16). Used by the sending engine, previews and test sends.
 *
 *   const ctx = await prepareRenderContext(mailbox);
 *   const out = renderMessage({ lead, mailbox, settings, nodeCfg, variant, msgRef, ctx, ... });
 *   -> { subject, html, text, format, links:[{idx,url}], missing:[], trackOpens, trackClicks }
 */
const { DateTime } = require('luxon');
const { db, j } = require('../db');
const config = require('../config');
const { render } = require('../lib/template');
const { escapeHtml, looksLikeHtml, textToHtml, htmlToText } = require('../lib/html');
const { domainOf } = require('../lib/email');
const { zoneOr } = require('../lib/schedule');
const tokens = require('../lib/tokens');
const { getSetting } = require('./settings');

const STANDARD_FIELDS = ['email', 'first_name', 'last_name', 'company', 'title', 'website', 'phone', 'city', 'country', 'linkedin_url', 'timezone'];

/** Base URL (scheme+host) used for tracking/unsubscribe links of a mailbox. */
async function trackingBaseFor(mailbox) {
  if (mailbox?.domain_id) {
    const d = await db('domains').where({ id: mailbox.domain_id }).first();
    if (d?.tracking_host && d.tracking_verified_at) return `https://${d.tracking_host}`;
  }
  return config.appUrl;
}

/** Async lookups needed before rendering (cache per mailbox within a tick). */
async function prepareRenderContext(mailbox) {
  return { trackingBase: await trackingBaseFor(mailbox), general: await getSetting('general') };
}

/** Flatten a lead into template variables (lowercase keys). */
function leadVars(lead) {
  const vars = {};
  for (const f of STANDARD_FIELDS) vars[f] = lead[f] ?? '';
  vars.full_name = [lead.first_name, lead.last_name].filter(Boolean).join(' ');
  vars.domain = domainOf(lead.email);
  const custom = j(lead.custom_json, {});
  for (const [k, v] of Object.entries(custom)) {
    const key = String(k).toLowerCase();
    if (!(key in vars) || vars[key] === '') vars[key] = v ?? '';
  }
  return vars;
}

/** Content fields (trusted fragments) excluding step overrides. */
function leadContent(lead) {
  const content = {};
  for (const [k, v] of Object.entries(j(lead.content_json, {}))) {
    if (!k.startsWith('__step')) content[String(k).toLowerCase()] = v ?? '';
  }
  return content;
}

/** Per-lead step overrides (FR-IMP-16): { subject, body } for a step number. */
function leadOverrides(lead, stepNumber) {
  const c = j(lead.content_json, {});
  const subject = c[`__step${stepNumber}_subject`];
  const body = c[`__step${stepNumber}_body`];
  return {
    subject: subject && String(subject).trim() ? String(subject) : null,
    body: body && String(body).trim() ? String(body) : null,
  };
}

function greetingTime(hour) {
  if (hour < 12) return 'morning';
  if (hour < 17) return 'afternoon';
  return 'evening';
}

/**
 * @param {object} a
 * @param {object} a.lead        leads row
 * @param {object} a.mailbox     mailboxes row
 * @param {object} a.settings    full campaign settings (campaignSettings())
 * @param {object} a.nodeCfg     full email node config (nodeConfig())
 * @param {object} a.variant     step_variants row ({ id, subject, body })
 * @param {number} a.nodeId
 * @param {string} a.msgRef      outbound msg_ref (or 'preview')
 * @param {object} a.ctx         from prepareRenderContext()
 * @param {string} [a.previousSubject] thread subject for reply-mode steps
 * @param {boolean} [a.preview]  disables tracking, uses inert unsubscribe link
 * @param {number} [a.atMs]      render time (for day_of_week / greeting_time)
 */
function renderMessage(a) {
  const { lead, mailbox, settings, nodeCfg, variant, ctx } = a;
  const preview = !!a.preview;
  const format = nodeCfg.body_format === 'html' ? 'html' : 'text';
  const base = ctx?.trackingBase || config.appUrl;
  const general = ctx?.general || {};
  const leadTz = zoneOr(settings.timezone_mode === 'fixed' ? settings.timezone : lead.timezone, settings.timezone);
  const at = DateTime.fromMillis(a.atMs || Date.now(), { zone: leadTz });

  const unsubscribeUrl = preview ? `${base}/u/preview` : `${base}/u/${tokens.unsubToken(lead.id, a.msgRef)}`;
  const senderName = mailbox?.display_name || '';
  const sigHtml = mailbox?.signature_html || (mailbox?.signature_text ? textToHtml(mailbox.signature_text) : '');
  const sigText = mailbox?.signature_text || (mailbox?.signature_html ? htmlToText(mailbox.signature_html) : '');

  const vars = {
    ...leadVars(lead),
    sender_name: senderName,
    sender_first_name: senderName.split(/\s+/)[0] || '',
    sender_email: mailbox?.email || '',
    signature: format === 'html' ? sigHtml : sigText,
    unsubscribe_url: unsubscribeUrl,
    unsubscribe_link: format === 'html'
      ? `<a href="${escapeHtml(unsubscribeUrl)}">${escapeHtml(settings.unsubscribe_text || 'Unsubscribe')}</a>`
      : `${settings.unsubscribe_text || 'Unsubscribe'}: ${unsubscribeUrl}`,
    day_of_week: at.toFormat('cccc'),
    greeting_time: greetingTime(at.hour),
    company_name: general.company_name || '',
    company_address: general.company_address || '',
  };
  const raw = format === 'html' ? ['signature', 'unsubscribe_link'] : [];
  const content = leadContent(lead);
  const overrides = leadOverrides(lead, nodeCfg.step_number);
  const seed = `${lead.id}:${a.nodeId}:${variant?.id || 0}`;

  // ---- subject
  let subjectTpl = overrides.subject || variant?.subject || '';
  const prev = a.previousSubject || '';
  if (nodeCfg.thread_mode === 'reply' && prev && !String(subjectTpl).trim()) {
    subjectTpl = /^re:/i.test(prev) ? prev : `Re: ${prev}`;
  }
  const subj = render(subjectTpl, { vars, content, format: 'text', seed: `${seed}:s` });

  // ---- body
  let bodyTpl = overrides.body || variant?.body || '';
  if (format === 'html' && !looksLikeHtml(bodyTpl)) bodyTpl = textToHtml(bodyTpl);
  const hasSig = /\{\{\s*signature\b/.test(bodyTpl);
  if (settings.append_signature && !hasSig && (sigHtml || sigText)) {
    bodyTpl += format === 'html' ? '<br><br>{{signature}}' : '\n\n{{signature}}';
  }
  if (settings.footer && String(settings.footer).trim()) {
    bodyTpl += format === 'html' ? `<br><br>${textToHtml(settings.footer)}` : `\n\n${settings.footer}`;
  }
  const body = render(bodyTpl, { vars, content, raw, format, seed: `${seed}:b` });

  const missing = [...new Set([...subj.missing, ...body.missing])];
  const subject = subj.output.replace(/\s+/g, ' ').trim();

  const trackOpens = format === 'html' && !preview && !!(nodeCfg.track_opens ?? settings.track_opens);
  const trackClicks = format === 'html' && !preview && !!(nodeCfg.track_clicks ?? settings.track_clicks);

  let html = null;
  let text;
  const links = [];
  if (format === 'html') {
    html = body.output;
    text = htmlToText(html);
    if (trackClicks) {
      html = html.replace(/(<a\s[^>]*?href\s*=\s*)(["'])([^"']+)\2/gi, (m, pre, q, href) => {
        const url = href.replace(/&amp;/g, '&');
        if (!/^https?:\/\//i.test(url) || url === unsubscribeUrl || url.startsWith(`${base}/u/`)) return m;
        const idx = links.length;
        links.push({ idx, url });
        return `${pre}${q}${base}/c/${tokens.clickToken(a.msgRef, idx)}${q}`;
      });
    }
    if (trackOpens) {
      html += `<img src="${base}/o/${tokens.openToken(a.msgRef)}.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;
    }
    html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${html}</div>`;
  } else {
    text = body.output.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  return { subject, html, text, format, links, missing, trackOpens, trackClicks, unsubscribeUrl };
}

module.exports = { prepareRenderContext, trackingBaseFor, renderMessage, leadVars, leadContent, leadOverrides, STANDARD_FIELDS };
