'use strict';
/**
 * Public, unauthenticated endpoints (mounted at '/' before sessions & CSRF):
 *   GET  /o/:token(.gif)            open pixel            (FR-TRK-1, FR-TRK-7)
 *   GET  /c/:token                  click redirect        (FR-TRK-2)
 *   GET  /u/preview                 inert demo page
 *   GET  /u/:token                  unsubscribe + page    (FR-UNS-2)
 *   POST /u/:token                  RFC 8058 one-click    (FR-UNS-3)
 *   POST /u/:token/reason           optional reason after unsubscribing
 *   POST /hooks/meeting/:secret     meeting-booked webhook (FR-STOP-8)
 *   GET  /.well-known/mailer-verify tracking-host verification (FR-TD-3)
 *
 * These handlers never fail visibly: errors are logged and a sane response is returned.
 */
const express = require('express');
const { db, now, j } = require('../../db');
const tokens = require('../../lib/tokens');
const { hashIp, safeEqual } = require('../../lib/crypto');
const { normalizeEmail, isValidEmail } = require('../../lib/email');
const { recordEvent, unsubscribeLead, markMeetingBooked } = require('../../services/leadState');
const { isSuppressed } = require('../../services/suppression');
const { getSetting } = require('../../services/settings');
const { classifyOpen, classifyClick } = require('./bots');
const log = require('../../lib/logger')('tracking');

const router = express.Router();

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function sendGif(res) {
  res.set({
    'Content-Type': 'image/gif',
    'Content-Length': GIF.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
  });
  return res.status(200).end(GIF);
}

function messageDims(m) {
  return {
    outboundMessageId: m.id, campaignLeadId: m.campaign_lead_id, leadId: m.lead_id, campaignId: m.campaign_id,
    nodeId: m.node_id, variantId: m.variant_id, mailboxId: m.mailbox_id,
  };
}

async function messageByRef(msgRef) {
  if (!msgRef || !/^[A-Za-z0-9]+$/.test(msgRef)) return null;
  return db('outbound_messages').where({ msg_ref: msgRef }).first();
}

async function homepage() {
  try {
    const g = await getSetting('general');
    return g.homepage_url || '/';
  } catch {
    return '/';
  }
}

// ------------------------------------------------------------------ open pixel
router.get('/o/:token', async (req, res) => {
  try {
    const t = tokens.parse(req.params.token);
    if (t && t.type === 'open') {
      const m = await messageByRef(t.msgRef);
      if (m && m.kind !== 'test') {
        const at = now();
        const ua = req.get('user-agent') || '';
        const classification = classifyOpen({ ua, ip: req.ip, method: req.method, sentAt: m.sent_at, at });
        await recordEvent({ type: 'open', ...messageDims(m), occurredAt: at, ipHash: hashIp(req.ip), userAgent: ua.slice(0, 500), classification });
        if (classification === 'human' && !m.opened_at) {
          await db('outbound_messages').where({ id: m.id }).whereNull('opened_at').update({ opened_at: at, updated_at: at });
        }
      }
    }
  } catch (err) {
    log.error({ err }, 'open tracking failed');
  }
  return sendGif(res);
});

// ------------------------------------------------------------------ click redirect
router.get('/c/:token', async (req, res) => {
  let target = null;
  try {
    const t = tokens.parse(req.params.token);
    if (t && t.type === 'click' && Number.isInteger(t.idx)) {
      const m = await messageByRef(t.msgRef);
      if (m) {
        const link = await db('tracked_links').where({ outbound_message_id: m.id, idx: t.idx }).first();
        if (link && /^https?:\/\//i.test(link.url)) {
          target = link.url;
          if (m.kind !== 'test') {
            const at = now();
            const ua = req.get('user-agent') || '';
            const recent = await db('events').where({ outbound_message_id: m.id, type: 'click' })
              .andWhere('occurred_at', '>=', at - 2000).select('meta_json');
            const recentOther = recent.filter((r) => Number(j(r.meta_json, {}).idx) !== t.idx).length;
            const classification = classifyClick({ ua, method: req.method, sentAt: m.sent_at, at, recentOtherLinkClicks: recentOther });
            await recordEvent({
              type: 'click', ...messageDims(m), occurredAt: at, ipHash: hashIp(req.ip), userAgent: ua.slice(0, 500),
              classification, meta: { url: link.url, idx: t.idx },
            });
            if (classification === 'human' && !m.clicked_at) {
              await db('outbound_messages').where({ id: m.id }).whereNull('clicked_at').update({ clicked_at: at, updated_at: at });
            }
          }
        }
      }
    }
  } catch (err) {
    log.error({ err }, 'click tracking failed');
  }
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  return res.redirect(302, target || (await homepage()));
});

// ------------------------------------------------------------------ unsubscribe
const UNSUB_REASONS = [
  ['not_relevant', 'Not relevant to me'],
  ['too_many', 'Too many emails'],
  ['never_signed_up', "I don't know you"],
  ['other', 'Other'],
];

function renderPublic(req, res, view, data, status = 200) {
  req.app.render(view, data, (err, html) => {
    if (err) {
      log.error({ err }, 'public view render failed');
      return res.status(status).type('text').send(data.heading || 'Done');
    }
    res.status(status).set('Cache-Control', 'no-store').send(html);
  });
}

async function pageData(extra) {
  let company = '';
  try { company = (await getSetting('general')).company_name || ''; } catch { /* ignore */ }
  return { company, reasons: UNSUB_REASONS, ...extra };
}

/** Resolve and apply an unsubscribe token. Returns { ok, already }. */
async function applyUnsubscribe(token, source) {
  const t = tokens.parse(token);
  if (!t || t.type !== 'unsubscribe' || !t.leadId) return { ok: false };
  const lead = await db('leads').where({ id: t.leadId }).first();
  if (!lead) return { ok: false };
  if (await isSuppressed(lead.email)) {
    // already suppressed: still make sure nothing keeps running
    const live = await db('campaign_leads').where({ lead_id: lead.id }).whereIn('status', ['pending', 'active', 'waiting', 'paused_manual', 'paused_ooo']).first();
    if (!live) return { ok: true, already: true, lead };
  }
  const m = t.msgRef ? await messageByRef(t.msgRef) : null;
  await unsubscribeLead(lead.id, { source, outboundMessageId: m?.id ?? null, campaignId: m?.campaign_id ?? null });
  return { ok: true, already: false, lead };
}

router.get('/u/preview', async (req, res) => {
  renderPublic(req, res, 'public/unsubscribe', await pageData({ state: 'preview', token: 'preview' }));
});

router.get('/u/:token', async (req, res) => {
  try {
    const r = await applyUnsubscribe(req.params.token, 'link');
    if (!r.ok) return renderPublic(req, res, 'public/unsubscribe', await pageData({ state: 'invalid', token: '' }), 404);
    return renderPublic(req, res, 'public/unsubscribe', await pageData({ state: 'done', token: req.params.token, email: r.lead.email }));
  } catch (err) {
    log.error({ err }, 'unsubscribe failed');
    return renderPublic(req, res, 'public/unsubscribe', await pageData({ state: 'error', token: '' }), 500);
  }
});

router.post('/u/:token', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
  try {
    if (req.params.token === 'preview') return res.type('text').send('OK');
    const r = await applyUnsubscribe(req.params.token, 'one_click');
    if (!r.ok) return res.status(404).type('text').send('Unknown unsubscribe link');
    return res.type('text').send('You have been unsubscribed.');
  } catch (err) {
    log.error({ err }, 'one-click unsubscribe failed');
    return res.status(500).type('text').send('Error');
  }
});

router.post('/u/:token/reason', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
  try {
    const t = tokens.parse(req.params.token);
    const reason = UNSUB_REASONS.find((r) => r[0] === req.body.reason)?.[0];
    if (t && t.type === 'unsubscribe' && reason) {
      const lead = await db('leads').where({ id: t.leadId }).first();
      if (lead) await recordEvent({ type: 'note', leadId: lead.id, meta: { unsubscribe_reason: reason } });
    }
  } catch (err) {
    log.error({ err }, 'unsubscribe reason failed');
  }
  renderPublic(req, res, 'public/unsubscribe', await pageData({ state: 'reason_saved', token: '' }));
});

// ------------------------------------------------------------------ meeting webhook
/** Pull attendee emails out of Cal.com, Calendly, Zapier/Make or generic payloads. */
function extractMeetingEmails(body) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && isValidEmail(v)) out.add(normalizeEmail(v)); };
  if (!body || typeof body !== 'object') return [];
  const trigger = String(body.triggerEvent || body.event || '').toLowerCase();
  if (/cancel|reschedul.*cancel|no_show/.test(trigger)) return [];
  const p = body.payload && typeof body.payload === 'object' ? body.payload : {};
  (Array.isArray(p.attendees) ? p.attendees : []).forEach((a) => add(a && a.email));
  add(p.invitee && p.invitee.email);
  add(p.email);
  add(body.email);
  add(body.invitee_email);
  add(body.attendee_email);
  (Array.isArray(body.emails) ? body.emails : []).forEach(add);
  (Array.isArray(body.attendees) ? body.attendees : []).forEach((a) => add(typeof a === 'string' ? a : a && a.email));
  return [...out];
}

router.post('/hooks/meeting/:secret', express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const secret = await getSetting('meeting_webhook_secret', null);
    if (!secret || typeof secret !== 'string' || !safeEqual(req.params.secret, secret)) {
      return res.status(404).json({ ok: false });
    }
    const emails = extractMeetingEmails(req.body);
    let matched = 0;
    let stopped = 0;
    for (const email of emails) {
      const lead = await db('leads').where({ email }).first();
      if (!lead) continue;
      matched++;
      stopped += await markMeetingBooked(lead.id, { source: 'webhook', meta: { provider: req.body?.triggerEvent || req.body?.event || 'generic' } });
    }
    return res.json({ ok: true, emails: emails.length, matched, stopped });
  } catch (err) {
    log.error({ err }, 'meeting webhook failed');
    return res.status(500).json({ ok: false });
  }
});

// ------------------------------------------------------------------ tracking host verification
router.get('/.well-known/mailer-verify', async (req, res) => {
  try {
    const host = String(req.hostname || '').toLowerCase();
    const d = host ? await db('domains').whereRaw('LOWER(tracking_host) = ?', [host]).first() : null;
    if (!d || !d.tracking_verify_token) return res.status(404).type('text').send('Not found');
    return res.type('text').set('Cache-Control', 'no-store').send(d.tracking_verify_token);
  } catch (err) {
    log.error({ err }, 'verify failed');
    return res.status(404).type('text').send('Not found');
  }
});

router.extractMeetingEmails = extractMeetingEmails;
module.exports = router;
