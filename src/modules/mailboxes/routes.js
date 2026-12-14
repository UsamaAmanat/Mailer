'use strict';
/**
 * /mailboxes — connect and manage sending accounts (SRS §4.2).
 * Admins add/edit/delete; members see mailboxes assigned to them; viewers read-only.
 */
const express = require('express');
const multer = require('multer');
const { db, now } = require('../../db');
const { encrypt } = require('../../lib/crypto');
const { normalizeEmail, isValidEmail, domainOf } = require('../../lib/email');
const { sanitizeFragment } = require('../../lib/html');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED } = require('../../lib/constants');
const { audit } = require('../../services/audit');
const { mailboxIdsForUser, isAdmin } = require('../../services/access');
const { HttpError, flash, requireAdmin, idParam } = require('../../web/middleware');
const svc = require('./service');
const health = require('../deliverability/health');
const { warmupQuota, rampDay, warmupSummary } = require('../deliverability/warmup');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
const STYLES = ['/public/css/deliverability.css'];
const SCRIPTS = ['/public/js/deliverability.js'];

async function loadMailbox(req) {
  const id = idParam(req);
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) throw new HttpError(404, 'Mailbox not found.');
  const ids = await mailboxIdsForUser(req.user);
  if (ids !== null && !ids.includes(Number(mb.id))) throw new HttpError(404, 'Mailbox not found.');
  return mb;
}

/** Strip credentials before passing a row to views. */
function publicMailbox(mb) {
  const { smtp_pass_enc, imap_pass_enc, ...rest } = mb;
  return { ...rest, has_smtp_password: !!smtp_pass_enc, has_imap_password: !!imap_pass_enc };
}

// ------------------------------------------------------------------ list
router.get('/', async (req, res) => {
  const ids = await mailboxIdsForUser(req.user);
  const q = db('mailboxes').orderBy('email');
  if (ids !== null) q.whereIn('id', ids.length ? ids : [-1]);
  if (req.query.status) q.where({ status: req.query.status });
  const mailboxes = (await q).map(publicMailbox);
  const domains = await db('domains').whereIn('id', [...new Set(mailboxes.map((m) => m.domain_id).filter(Boolean))]);
  const sentToday = await svc.sentTodayMap(mailboxes);
  const t = now();
  const groups = new Map();
  for (const mb of mailboxes) {
    const key = Number(mb.domain_id) || 0;
    if (!groups.has(key)) groups.set(key, { domain: domains.find((d) => Number(d.id) === key) || { name: domainOf(mb.email) }, mailboxes: [] });
    groups.get(key).mailboxes.push({
      ...mb,
      sent_today: sentToday.get(Number(mb.id)) || 0,
      effective_limit: svc.effectiveDailyLimit(mb, t),
      warmup_quota: warmupQuota(mb, t),
      ramp_day: rampDay(mb, t),
    });
  }
  const counts = { total: mailboxes.length };
  for (const m of mailboxes) counts[m.status] = (counts[m.status] || 0) + 1;
  return res.page('mailboxes/index', {
    title: 'Mailboxes', groups: [...groups.values()], counts, styles: STYLES, filter: req.query.status || '',
  });
});

// ------------------------------------------------------------------ create
router.get('/new', requireAdmin, (req, res) => {
  return res.page('mailboxes/new', { title: 'Connect a mailbox', presets: svc.PRESETS, form: { provider: 'directadmin' }, styles: STYLES, scripts: SCRIPTS });
});

/** Build an unsaved mailbox object from form input for connection tests. */
async function transientMailbox(input) {
  const existing = input.mailbox_id ? await db('mailboxes').where({ id: Number(input.mailbox_id) }).first() : null;
  const email = normalizeEmail(input.email || existing?.email);
  if (!isValidEmail(email)) throw new HttpError(422, 'Enter a valid email address first.');
  const server = svc.serverFromInput(input, email, existing || {});
  return {
    email,
    ...(existing || {}),
    ...server,
    smtp_pass_enc: server.smtp_pass_enc || existing?.smtp_pass_enc || encrypt(''),
    imap_pass_enc: server.imap_pass_enc || existing?.imap_pass_enc || encrypt(''),
  };
}

router.post('/test', requireAdmin, async (req, res) => {
  if (svc.PRESETS[req.body.provider]?.unsupported) {
    return res.partial('mailboxes/_test_result', { result: null, unsupported: true });
  }
  const mb = await transientMailbox(req.body);
  const result = await svc.testConnection(mb);
  return res.partial('mailboxes/_test_result', { result, unsupported: false });
});

router.post('/', requireAdmin, async (req, res) => {
  try {
    const id = await svc.createMailbox({ ...req.body, form_submitted: '1' }, { userId: req.user.id, activateNow: req.body.activate_now === 'on' });
    await audit(req, 'mailbox.created', { entity: 'mailbox', entityId: id, meta: { email: normalizeEmail(req.body.email) } });
    const r = await svc.testAndRecord(id);
    if (r.smtp.ok && r.imap.ok) flash(req, 'success', 'Mailbox connected. SMTP and IMAP tests passed.');
    else flash(req, 'warning', `Mailbox saved, but the connection test failed: ${!r.smtp.ok ? 'SMTP ' + r.smtp.error : 'IMAP ' + r.imap.error}`);
    const { enqueue } = require('../../services/jobs');
    const mb = await db('mailboxes').where({ id }).first();
    if (mb.domain_id) await enqueue('dns.check', { domainId: mb.domain_id }).catch(() => {});
    res.redirect(`/mailboxes/${id}`);
  } catch (err) {
    if (!err.expose) throw err;
    res.status(422);
    const { smtp_password, imap_password, ...form } = req.body;
    return res.page('mailboxes/new', { title: 'Connect a mailbox', presets: svc.PRESETS, form, error: err.message, styles: STYLES, scripts: SCRIPTS });
  }
});

// ------------------------------------------------------------------ bulk
router.get('/bulk', requireAdmin, (req, res) => {
  return res.page('mailboxes/bulk', { title: 'Bulk add mailboxes', styles: STYLES, scripts: SCRIPTS, result: null });
});

router.post('/bulk', requireAdmin, upload.single('file'), async (req, res) => {
  const text = req.file ? req.file.buffer.toString('utf8') : String(req.body.csv || '');
  if (!text.trim()) throw new HttpError(422, 'Paste CSV rows or choose a CSV file.');
  const result = await svc.bulkCreate(text, { userId: req.user.id, defaultProvider: req.body.provider || 'directadmin', activateNow: req.body.activate_now === 'on' });
  await audit(req, 'mailbox.bulk_created', { meta: { created: result.created, errors: result.errors.length } });
  if (result.created) {
    const { enqueue } = require('../../services/jobs');
    const recent = await db('mailboxes').where('created_at', '>=', now() - 120000).select('id', 'domain_id');
    for (const m of recent) await enqueue('mailbox.test', { mailboxId: m.id }).catch(() => {});
    for (const d of new Set(recent.map((m) => m.domain_id).filter(Boolean))) await enqueue('dns.check', { domainId: d }).catch(() => {});
  }
  return res.page('mailboxes/bulk', { title: 'Bulk add mailboxes', styles: STYLES, scripts: SCRIPTS, result });
});

// ------------------------------------------------------------------ detail
router.get('/:id', async (req, res) => {
  const raw = await loadMailbox(req);
  const mb = publicMailbox(raw);
  const domain = mb.domain_id ? await db('domains').where({ id: mb.domain_id }).first() : null;
  const stats = await svc.mailboxStats(mb.id, 30);
  const healthResult = health.computeHealthScore(await health.scoreInputs(domain, [Number(mb.id)]));
  const sentToday = (await svc.sentTodayMap([mb])).get(Number(mb.id)) || 0;
  const t = now();
  const users = isAdmin(req.user) ? await db('users').where({ is_active: 1 }).whereNot({ role: 'viewer' }).orderBy('name') : [];
  const assigned = new Set((await db('mailbox_users').where({ mailbox_id: mb.id }).pluck('user_id')).map(Number));
  const liveEnrollments = Number((await db('campaign_leads').where({ mailbox_id: mb.id }).whereIn('status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).count({ n: '*' }).first()).n);
  const campaigns = await db('campaign_mailboxes as cm').join('campaigns as c', 'c.id', 'cm.campaign_id').where('cm.mailbox_id', mb.id).select('c.id', 'c.name', 'c.status');
  const warm = (await warmupSummary([Number(mb.id)])).get(Number(mb.id));
  const failedRecent = await db('outbound_messages').where({ mailbox_id: mb.id }).whereIn('status', ['failed', 'uncertain']).orderBy('updated_at', 'desc').limit(8)
    .select('id', 'to_email', 'status', 'error', 'bounce_type', 'updated_at');
  return res.page('mailboxes/show', {
    title: mb.email, mb, domain, stats, health: healthResult, sentToday, users, assigned, liveEnrollments, campaigns, warm, failedRecent,
    effectiveLimit: svc.effectiveDailyLimit(mb, t), warmupQuota: warmupQuota(mb, t), rampDay: rampDay(mb, t), presets: svc.PRESETS,
    signaturePreview: mb.signature_html ? sanitizeFragment(mb.signature_html) : null,
    tab: ['settings', 'connection', 'access'].includes(req.query.tab) ? req.query.tab : 'overview',
    charts: true, styles: STYLES, scripts: SCRIPTS,
  });
});

router.post('/:id/settings', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  await svc.updateMailboxSettings(mb.id, req.body);
  await audit(req, 'mailbox.updated', { entity: 'mailbox', entityId: mb.id });
  flash(req, 'success', 'Mailbox settings saved.');
  res.redirect(`/mailboxes/${mb.id}?tab=settings`);
});

router.post('/:id/credentials', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  if (svc.PRESETS[req.body.provider]?.unsupported) throw new HttpError(422, 'Microsoft 365 requires OAuth2, which is not supported yet.');
  await svc.updateMailboxCredentials(mb.id, { ...req.body, form_submitted: '1' });
  await audit(req, 'mailbox.credentials_changed', { entity: 'mailbox', entityId: mb.id, meta: { password_changed: !!req.body.smtp_password || !!req.body.imap_password } });
  const r = await svc.testAndRecord(mb.id);
  if (r.smtp.ok && r.imap.ok) flash(req, 'success', 'Connection settings saved and verified.');
  else flash(req, 'warning', `Saved, but the test failed: ${!r.smtp.ok ? 'SMTP ' + r.smtp.error : 'IMAP ' + r.imap.error}`);
  res.redirect(`/mailboxes/${mb.id}?tab=connection`);
});

router.post('/:id/test', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  const result = await svc.testAndRecord(mb.id);
  return res.partial('mailboxes/_test_result', { result, unsupported: false });
});

router.post('/:id/status', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  const action = String(req.body.action || '');
  const updated = await svc.setStatus(mb.id, action);
  if (!updated) throw new HttpError(422, 'Unknown action.');
  await audit(req, `mailbox.${action}`, { entity: 'mailbox', entityId: mb.id });
  const msg = { activate: 'Mailbox activated for campaigns.', resume: 'Mailbox resumed.', pause: 'Mailbox paused.', disable: 'Mailbox disabled.', warm: 'Mailbox set to warming.' };
  flash(req, 'success', msg[action]);
  res.redirect(`/mailboxes/${mb.id}`);
});

router.post('/:id/users', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(Boolean);
  await db.transaction(async (trx) => {
    await trx('mailbox_users').where({ mailbox_id: mb.id }).del();
    if (ids.length) await trx('mailbox_users').insert(ids.map((user_id) => ({ mailbox_id: mb.id, user_id })));
  });
  await audit(req, 'mailbox.access_changed', { entity: 'mailbox', entityId: mb.id, meta: { user_ids: ids } });
  flash(req, 'success', 'Access updated.');
  res.redirect(`/mailboxes/${mb.id}?tab=access`);
});

router.post('/:id/delete', requireAdmin, async (req, res) => {
  const mb = await loadMailbox(req);
  const live = Number((await db('campaign_leads').where({ mailbox_id: mb.id }).whereIn('status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).count({ n: '*' }).first()).n);
  if (live > 0) {
    flash(req, 'error', `This mailbox is the sender for ${live} active lead(s). Disable it instead, or wait for those sequences to finish.`);
    return res.redirect(`/mailboxes/${mb.id}`);
  }
  await db('outbound_messages').where({ mailbox_id: mb.id, status: 'queued' }).update({ status: 'cancelled', updated_at: now() });
  await db('mailboxes').where({ id: mb.id }).del();
  await audit(req, 'mailbox.deleted', { entity: 'mailbox', entityId: mb.id, meta: { email: mb.email } });
  flash(req, 'success', `${mb.email} removed.`);
  res.redirect('/mailboxes');
});

module.exports = router;
