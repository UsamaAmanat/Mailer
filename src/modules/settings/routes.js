'use strict';
/**
 * Settings & administration (FR-SET-*, FR-AUTH-3/6, FR-NTF-3, FR-STOP-8, CMP-3). Admin only.
 *   /settings/general | sending | team | security | categories | integrations | retention | audit | status
 */
const express = require('express');
const { z } = require('zod');
const { db, now, j, js, insertId, isSqlite } = require('../../db');
const config = require('../../config');
const { CATEGORIES, ROLES } = require('../../lib/constants');
const { encrypt, decrypt, randomToken } = require('../../lib/crypto');
const { validZone } = require('../../lib/schedule');
const { audit } = require('../../services/audit');
const { getSetting, setSetting } = require('../../services/settings');
const { sendSystemEmail } = require('../../services/systemMail');
const { paginate } = require('../../services/paginate');
const { HttpError, flash, validate, requireAdmin, idParam } = require('../../web/middleware');
const { deliverWebhookJob, WEBHOOK_EVENTS } = require('./webhooks');

const router = express.Router();
router.use(requireAdmin);

const TABS = [
  { key: 'general', label: 'General', icon: 'building-2' },
  { key: 'sending', label: 'Sending', icon: 'send' },
  { key: 'team', label: 'Team', icon: 'users' },
  { key: 'security', label: 'Security', icon: 'shield-check' },
  { key: 'categories', label: 'Reply categories', icon: 'tags' },
  { key: 'integrations', label: 'Webhooks & integrations', icon: 'webhook' },
  { key: 'retention', label: 'Data retention', icon: 'database' },
  { key: 'audit', label: 'Audit log', icon: 'scroll-text' },
  { key: 'status', label: 'System status', icon: 'activity' },
];

const WORKER_INTERVALS = { send: 60000, inbox: 120000, maintain: 900000, health: 86400000 };
const EDITABLE_CATEGORIES = ['interested', 'meeting', 'not_interested', 'not_now', 'wrong_person', 'unsubscribe', 'ooo', 'auto_reply', 'left_company'];

function page(res, tab, locals = {}) {
  const t = TABS.find((x) => x.key === tab);
  return res.page(`settings/${tab}`, { title: `Settings · ${t.label}`, tab, tabs: TABS, styles: ['/public/css/reports.css'], ...locals });
}

const checkbox = (v) => v === 'on' || v === '1' || v === 'true' || v === true;

router.get('/', (req, res) => res.redirect('/settings/general'));

// ------------------------------------------------------------------ general
router.get('/general', async (req, res) => {
  const general = await getSetting('general');
  const mailboxes = await db('mailboxes').whereNot({ status: 'disabled' }).orderBy('email').select('id', 'email', 'display_name');
  page(res, 'general', { general, mailboxes });
});

router.post('/general', async (req, res) => {
  const d = validate(z.object({
    company_name: z.string().trim().max(120).default(''),
    company_address: z.string().trim().max(500).default(''),
    homepage_url: z.union([z.literal(''), z.string().trim().url('Homepage must be a full URL (https://…)').max(500)]).default(''),
    default_timezone: z.string().trim().max(64).default('UTC'),
    system_mailbox_id: z.string().optional().default(''),
  }), req.body);
  if (!validZone(d.default_timezone)) throw new HttpError(422, `Unknown timezone "${d.default_timezone}". Use an IANA name such as Europe/London.`);
  const mbId = parseInt(d.system_mailbox_id, 10) || null;
  if (mbId && !(await db('mailboxes').where({ id: mbId }).first())) throw new HttpError(422, 'Mailbox not found.');
  const general = await getSetting('general');
  await setSetting('general', { ...general, ...d, system_mailbox_id: mbId });
  await audit(req, 'settings.general', { meta: { ...d, system_mailbox_id: mbId } });
  flash(req, 'success', 'General settings saved.');
  res.redirect('/settings/general');
});

router.post('/general/test-email', async (req, res) => {
  try {
    const sent = await sendSystemEmail({ to: req.user.email, subject: 'Mailer test email', text: 'Your system mailbox is configured correctly.' });
    flash(req, sent ? 'success' : 'warning', sent ? `Test email sent to ${req.user.email}.` : 'No system mailbox selected.');
  } catch (err) {
    flash(req, 'error', `Sending failed: ${err.message}`);
  }
  res.redirect('/settings/general');
});

// ------------------------------------------------------------------ sending
router.get('/sending', async (req, res) => {
  const sending = await getSetting('sending');
  page(res, 'sending', { sending, envCaps: config.caps });
});

router.post('/sending', async (req, res) => {
  const num = (v, min, max) => z.coerce.number().int().min(min).max(max).parse(v === '' || v === undefined ? 0 : v);
  let d;
  try {
    d = {
      paused: checkbox(req.body.paused),
      global_hourly_cap: num(req.body.global_hourly_cap, 0, 100000),
      global_daily_cap: num(req.body.global_daily_cap, 0, 1000000),
      imap_stale_hours: num(req.body.imap_stale_hours, 0, 720),
    };
  } catch {
    throw new HttpError(422, 'Caps and hours must be whole numbers (0 = unlimited / disabled).');
  }
  const prev = await getSetting('sending');
  await setSetting('sending', { ...prev, ...d });
  await audit(req, 'settings.sending', { meta: d });
  flash(req, 'success', d.paused ? 'Saved. All sending is paused.' : 'Sending settings saved.');
  res.redirect('/settings/sending');
});

router.post('/sending/toggle', async (req, res) => {
  const prev = await getSetting('sending');
  const paused = !prev.paused;
  await setSetting('sending', { ...prev, paused });
  await audit(req, paused ? 'sending.paused' : 'sending.resumed');
  flash(req, paused ? 'warning' : 'success', paused ? 'All sending paused.' : 'Sending resumed.');
  res.redirect(String(req.body.back || '').startsWith('/') ? req.body.back : '/settings/sending');
});

// ------------------------------------------------------------------ team
async function activeAdmins(excludeId = null) {
  const q = db('users').where({ role: 'admin', is_active: 1 });
  if (excludeId) q.whereNot({ id: excludeId });
  return Number((await q.count({ n: '*' }).first()).n);
}

router.get('/team', async (req, res) => {
  const users = await db('users').orderBy('is_active', 'desc').orderBy('name')
    .select('id', 'email', 'name', 'role', 'is_owner', 'is_active', 'totp_enabled', 'last_login_at', 'invite_token', 'invite_expires_at', 'password_hash', 'created_at');
  const mbCounts = new Map((await db('mailbox_users').groupBy('user_id').select('user_id').count({ n: '*' })).map((r) => [Number(r.user_id), Number(r.n)]));
  const links = req.session.teamLinks || null;
  delete req.session.teamLinks;
  page(res, 'team', {
    users: users.map((u) => ({ ...u, pending: !u.password_hash, mailboxCount: mbCounts.get(Number(u.id)) || 0, password_hash: undefined })),
    links, roles: ROLES,
  });
});

router.post('/team/invite', async (req, res) => {
  const d = validate(z.object({
    email: z.string().trim().toLowerCase().email('Enter a valid email'),
    name: z.string().trim().max(120).default(''),
    role: z.enum(['admin', 'member', 'viewer']),
  }), req.body);
  if (await db('users').where({ email: d.email }).first()) throw new HttpError(422, 'A user with that email already exists.');
  const token = randomToken(32);
  const t = now();
  const id = await insertId('users', {
    email: d.email, name: d.name, role: d.role, is_active: 1, invite_token: token, invite_expires_at: t + 7 * 86400000,
    created_at: t, updated_at: t,
  });
  const link = `${config.appUrl}/invite/${token}`;
  let emailed = false;
  try {
    emailed = await sendSystemEmail({
      to: d.email,
      subject: `You're invited to Mailer${req.user.name ? ` by ${req.user.name}` : ''}`,
      text: `Hi ${d.name || ''},\n\nYou've been invited to join the Mailer outreach workspace as ${d.role}.\nAccept the invitation (valid 7 days):\n${link}\n`,
    });
  } catch { emailed = false; }
  await audit(req, 'team.invite', { entity: 'user', entityId: id, meta: { email: d.email, role: d.role, emailed } });
  req.session.teamLinks = { kind: 'invite', email: d.email, link, emailed };
  flash(req, 'success', emailed ? `Invitation emailed to ${d.email}.` : `Invitation created for ${d.email}. Copy the link below.`);
  res.redirect('/settings/team');
});

async function loadTeamUser(req) {
  const u = await db('users').where({ id: idParam(req) }).first();
  if (!u) throw new HttpError(404, 'User not found');
  return u;
}

router.post('/team/:id/role', async (req, res) => {
  const u = await loadTeamUser(req);
  const role = validate(z.enum(['admin', 'member', 'viewer']), req.body.role);
  if (u.is_owner && role !== 'admin') throw new HttpError(422, "The workspace owner's role cannot be changed.");
  if (u.role === 'admin' && role !== 'admin' && (await activeAdmins(u.id)) === 0) throw new HttpError(422, 'At least one active admin is required.');
  await db('users').where({ id: u.id }).update({ role, updated_at: now() });
  await audit(req, 'team.role', { entity: 'user', entityId: u.id, meta: { from: u.role, to: role } });
  flash(req, 'success', `${u.email} is now ${role}.`);
  res.redirect('/settings/team');
});

router.post('/team/:id/deactivate', async (req, res) => {
  const u = await loadTeamUser(req);
  if (Number(u.id) === Number(req.user.id)) throw new HttpError(422, 'You cannot deactivate yourself.');
  if (u.is_owner) throw new HttpError(422, 'The workspace owner cannot be deactivated.');
  if (u.role === 'admin' && (await activeAdmins(u.id)) === 0) throw new HttpError(422, 'At least one active admin is required.');
  await db('users').where({ id: u.id }).update({ is_active: 0, updated_at: now() });
  await db('sessions').where('sess', 'like', `%"userId":${Number(u.id)}%`).del();
  await audit(req, 'team.deactivate', { entity: 'user', entityId: u.id });
  flash(req, 'success', `${u.email} deactivated and signed out.`);
  res.redirect('/settings/team');
});

router.post('/team/:id/reactivate', async (req, res) => {
  const u = await loadTeamUser(req);
  await db('users').where({ id: u.id }).update({ is_active: 1, updated_at: now() });
  await audit(req, 'team.reactivate', { entity: 'user', entityId: u.id });
  flash(req, 'success', `${u.email} reactivated.`);
  res.redirect('/settings/team');
});

router.post('/team/:id/reset-link', async (req, res) => {
  const u = await loadTeamUser(req);
  const token = randomToken(32);
  await db('users').where({ id: u.id }).update({ reset_token: token, reset_expires_at: now() + 24 * 3600000, updated_at: now() });
  await audit(req, 'team.reset_link', { entity: 'user', entityId: u.id });
  req.session.teamLinks = { kind: 'reset', email: u.email, link: `${config.appUrl}/reset/${token}`, emailed: false };
  flash(req, 'success', `Password reset link created for ${u.email} (valid 24 hours).`);
  res.redirect('/settings/team');
});

router.post('/team/:id/resend-invite', async (req, res) => {
  const u = await loadTeamUser(req);
  if (u.password_hash) throw new HttpError(422, 'This user has already accepted the invitation.');
  const token = randomToken(32);
  await db('users').where({ id: u.id }).update({ invite_token: token, invite_expires_at: now() + 7 * 86400000, updated_at: now() });
  const link = `${config.appUrl}/invite/${token}`;
  let emailed = false;
  try { emailed = await sendSystemEmail({ to: u.email, subject: 'Your Mailer invitation', text: `Accept your invitation (valid 7 days):\n${link}\n` }); } catch { emailed = false; }
  await audit(req, 'team.reinvite', { entity: 'user', entityId: u.id });
  req.session.teamLinks = { kind: 'invite', email: u.email, link, emailed };
  flash(req, 'success', emailed ? 'Invitation re-sent.' : 'New invitation link created.');
  res.redirect('/settings/team');
});

router.post('/team/:id/delete', async (req, res) => {
  const u = await loadTeamUser(req);
  if (u.password_hash) throw new HttpError(422, 'Only pending invitations can be deleted. Deactivate active users instead.');
  await db('users').where({ id: u.id }).del();
  await audit(req, 'team.invite_deleted', { entity: 'user', entityId: u.id, meta: { email: u.email } });
  flash(req, 'success', 'Invitation deleted.');
  res.redirect('/settings/team');
});

// ------------------------------------------------------------------ security
router.get('/security', async (req, res) => {
  const security = await getSetting('security');
  const without2fa = await db('users').where({ is_active: 1, totp_enabled: 0 }).whereNotNull('password_hash').select('id', 'email', 'name');
  page(res, 'security', { security, without2fa });
});

router.post('/security', async (req, res) => {
  const require2fa = checkbox(req.body.require_2fa);
  if (require2fa && !req.user.totp_enabled) throw new HttpError(422, 'Enable two-factor authentication on your own account first (Account → Security).');
  const prev = await getSetting('security');
  await setSetting('security', { ...prev, require_2fa: require2fa });
  await audit(req, 'settings.security', { meta: { require_2fa: require2fa } });
  flash(req, 'success', 'Security settings saved.');
  res.redirect('/settings/security');
});

// ------------------------------------------------------------------ reply categories
function defaultCategoryRules() {
  try {
    const d = require('../inbox/rules').DEFAULT_CATEGORY_RULES;
    if (d && typeof d === 'object') return normalizeRules(structuredClone(d));
  } catch { /* inbox module not installed */ }
  return { threshold: 0.5, rules: [], custom_categories: [] };
}

function normalizeRules(r) {
  const out = { threshold: Number(r?.threshold ?? 0.5), rules: [], custom_categories: Array.isArray(r?.custom_categories) ? r.custom_categories : [] };
  const list = Array.isArray(r?.rules) ? r.rules : (r?.rules && typeof r.rules === 'object' ? Object.values(r.rules) : []);
  list.forEach((x) => {
    if (!x || !x.category) return;
    const phrases = Array.isArray(x.phrases) ? x.phrases : String(x.phrases || '').split(/\r?\n/);
    out.rules.push({ ...x, category: String(x.category), phrases: phrases.map((p) => String(p).trim()).filter(Boolean), weight: Number(x.weight ?? 1) || 1 });
  });
  if (!Number.isFinite(out.threshold)) out.threshold = 0.5;
  return out;
}

async function currentRules() {
  const stored = await getSetting('category_rules', null);
  return stored ? normalizeRules(stored) : defaultCategoryRules();
}

function categoryChoices(rules) {
  const builtin = CATEGORIES.filter((c) => EDITABLE_CATEGORIES.includes(c.key)).map((c) => ({ key: c.key, label: c.label, color: c.color }));
  return [...builtin, ...rules.custom_categories.map((c) => ({ ...c, custom: true }))];
}

router.get('/categories', async (req, res) => {
  const rules = await currentRules();
  const stored = await getSetting('category_rules', null);
  page(res, 'categories', { rules, choices: categoryChoices(rules), isDefault: !stored });
});

router.post('/categories', async (req, res) => {
  const current = await currentRules();
  const threshold = Number(req.body.threshold);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 10) throw new HttpError(422, 'Threshold must be a number between 0 and 10.');
  const valid = new Set(categoryChoices(current).map((c) => c.key));
  const raw = req.body.rules ? (Array.isArray(req.body.rules) ? req.body.rules : Object.values(req.body.rules)) : [];
  const rules = [];
  raw.forEach((r, i) => {
    if (!r || !valid.has(r.category)) return;
    const phrases = String(r.phrases || '').split(/\r?\n/).map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (!phrases.length) return;
    const original = current.rules[Number(r.index ?? i)] || {};
    rules.push({ ...original, category: r.category, phrases: [...new Set(phrases)].slice(0, 500), weight: Math.min(10, Math.max(0.1, Number(r.weight) || 1)) });
  });
  await setSetting('category_rules', { ...current, threshold, rules });
  await audit(req, 'settings.categories', { meta: { rules: rules.length, threshold } });
  flash(req, 'success', 'Reply categorization rules saved.');
  res.redirect('/settings/categories');
});

router.post('/categories/custom', async (req, res) => {
  const d = validate(z.object({
    label: z.string().trim().min(1, 'Label is required').max(40),
    color: z.enum(['green', 'teal', 'blue', 'purple', 'amber', 'red', 'gray']).default('blue'),
  }), req.body);
  const current = await currentRules();
  const key = `custom_${d.label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24)}`;
  if (key === 'custom_' || categoryChoices(current).some((c) => c.key === key)) throw new HttpError(422, 'A category with that name already exists.');
  current.custom_categories.push({ key, label: d.label, color: d.color });
  await setSetting('category_rules', current);
  await audit(req, 'settings.category_added', { meta: { key } });
  flash(req, 'success', `Category "${d.label}" added. Add phrases for it below.`);
  res.redirect('/settings/categories');
});

router.post('/categories/custom/:key/delete', async (req, res) => {
  const current = await currentRules();
  const key = String(req.params.key);
  current.custom_categories = current.custom_categories.filter((c) => c.key !== key);
  current.rules = current.rules.filter((r) => r.category !== key);
  await setSetting('category_rules', current);
  await audit(req, 'settings.category_deleted', { meta: { key } });
  flash(req, 'success', 'Category removed.');
  res.redirect('/settings/categories');
});

router.post('/categories/reset', async (req, res) => {
  await db('settings').where({ key: 'category_rules' }).del();
  await setSetting('category_rules', defaultCategoryRules());
  await audit(req, 'settings.categories_reset');
  flash(req, 'success', 'Rules reset to defaults.');
  res.redirect('/settings/categories');
});

// ------------------------------------------------------------------ integrations (webhooks + meeting webhook)
router.get('/integrations', async (req, res) => {
  const hooks = (await db('webhooks').orderBy('id')).map((w) => ({ ...w, events: j(w.events_json, []), secret: decrypt(w.secret_enc) }));
  const meetingSecret = await getSetting('meeting_webhook_secret', null);
  page(res, 'integrations', {
    hooks, events: WEBHOOK_EVENTS,
    meetingUrl: meetingSecret ? `${config.appUrl}/hooks/meeting/${meetingSecret}` : null,
  });
});

function parseEvents(body) {
  const list = [].concat(body.events || []).map(String).filter((e) => WEBHOOK_EVENTS.some(([k]) => k === e));
  if (!list.length) throw new HttpError(422, 'Select at least one event.');
  return list.includes('*') ? ['*'] : list;
}

const urlSchema = z.string().trim().url('Enter a valid URL').max(2000).refine((u) => /^https?:\/\//i.test(u), 'URL must start with http:// or https://');

router.post('/webhooks', async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 120);
  const url = validate(urlSchema, req.body.url);
  const events = parseEvents(req.body);
  const t = now();
  const id = await insertId('webhooks', {
    name, url, secret_enc: encrypt(randomToken(24)), events_json: js(events), is_active: 1, created_by: req.user.id, created_at: t, updated_at: t,
  });
  await audit(req, 'webhook.create', { entity: 'webhook', entityId: id, meta: { url, events } });
  flash(req, 'success', 'Webhook added. Use the signing secret to verify X-Mailer-Signature.');
  res.redirect('/settings/integrations');
});

async function loadHook(req) {
  const w = await db('webhooks').where({ id: idParam(req) }).first();
  if (!w) throw new HttpError(404, 'Webhook not found');
  return w;
}

router.post('/webhooks/:id/update', async (req, res) => {
  const w = await loadHook(req);
  const url = validate(urlSchema, req.body.url);
  const events = parseEvents(req.body);
  await db('webhooks').where({ id: w.id }).update({
    name: String(req.body.name || '').trim().slice(0, 120), url, events_json: js(events), is_active: checkbox(req.body.is_active) ? 1 : 0, updated_at: now(),
  });
  await audit(req, 'webhook.update', { entity: 'webhook', entityId: w.id, meta: { url, events } });
  flash(req, 'success', 'Webhook updated.');
  res.redirect('/settings/integrations');
});

router.post('/webhooks/:id/rotate', async (req, res) => {
  const w = await loadHook(req);
  await db('webhooks').where({ id: w.id }).update({ secret_enc: encrypt(randomToken(24)), updated_at: now() });
  await audit(req, 'webhook.rotate', { entity: 'webhook', entityId: w.id });
  flash(req, 'success', 'Signing secret rotated. Update your receiver.');
  res.redirect('/settings/integrations');
});

router.post('/webhooks/:id/delete', async (req, res) => {
  const w = await loadHook(req);
  await db('webhooks').where({ id: w.id }).del();
  await audit(req, 'webhook.delete', { entity: 'webhook', entityId: w.id, meta: { url: w.url } });
  flash(req, 'success', 'Webhook deleted.');
  res.redirect('/settings/integrations');
});

router.post('/webhooks/:id/test', async (req, res) => {
  const w = await loadHook(req);
  try {
    const r = await deliverWebhookJob({ webhookId: w.id, event: 'ping', payload: { message: 'Test delivery from Mailer', webhook_id: w.id }, ts: now() });
    flash(req, 'success', `Test delivered (HTTP ${r.status}).`);
  } catch (err) {
    flash(req, 'error', err.message);
  }
  res.redirect('/settings/integrations');
});

router.post('/integrations/meeting/regenerate', async (req, res) => {
  await setSetting('meeting_webhook_secret', randomToken(24));
  await audit(req, 'settings.meeting_webhook_regenerated');
  flash(req, 'success', 'Meeting webhook URL generated. Update it in your booking tool.');
  res.redirect('/settings/integrations#meeting');
});

router.post('/integrations/meeting/disable', async (req, res) => {
  await db('settings').where({ key: 'meeting_webhook_secret' }).del();
  await setSetting('meeting_webhook_secret', null);
  await audit(req, 'settings.meeting_webhook_disabled');
  flash(req, 'success', 'Meeting webhook disabled.');
  res.redirect('/settings/integrations#meeting');
});

// ------------------------------------------------------------------ retention
router.get('/retention', async (req, res) => {
  page(res, 'retention', { retention: await getSetting('retention') });
});

router.post('/retention', async (req, res) => {
  const d = validate(z.object({
    events_days: z.coerce.number().int().min(30, 'Keep events at least 30 days').max(3650),
    inbound_days: z.coerce.number().int().min(30, 'Keep replies at least 30 days').max(3650),
    logs_days: z.coerce.number().int().min(1).max(365),
  }), req.body);
  await setSetting('retention', d);
  await audit(req, 'settings.retention', { meta: d });
  flash(req, 'success', 'Retention settings saved.');
  res.redirect('/settings/retention');
});

// ------------------------------------------------------------------ audit log
router.get('/audit', async (req, res) => {
  const qb = db('audit_log as a').leftJoin('users as u', 'u.id', 'a.user_id')
    .select('a.*', 'u.email as user_email', 'u.name as user_name').orderBy('a.created_at', 'desc').orderBy('a.id', 'desc');
  const userId = parseInt(req.query.user_id, 10);
  if (userId) qb.where('a.user_id', userId);
  const action = String(req.query.action || '').trim();
  if (action) qb.where('a.action', 'like', `%${action.replace(/[%_]/g, '')}%`);
  const p = await paginate(qb, { page: req.query.page, perPage: 50 });
  const users = await db('users').orderBy('name').select('id', 'name', 'email');
  page(res, 'audit', { p, users, filters: { user_id: userId || '', action } });
});

// ------------------------------------------------------------------ system status
async function dbSize() {
  try {
    if (isSqlite()) {
      const pc = await db.raw('PRAGMA page_count');
      const ps = await db.raw('PRAGMA page_size');
      const n = (r) => Number(Object.values(Array.isArray(r) ? r[0] : r)[0]);
      return n(pc) * n(ps);
    }
    const r = await db.raw('SELECT SUM(data_length + index_length) AS size FROM information_schema.tables WHERE table_schema = DATABASE()');
    const rows = Array.isArray(r) ? r[0] : r;
    return Number((Array.isArray(rows) ? rows[0] : rows)?.size) || null;
  } catch {
    return null;
  }
}

router.get('/status', async (req, res) => {
  const t = now();
  const workers = [];
  for (const [name, every] of Object.entries(WORKER_INTERVALS)) {
    const last = await db('worker_runs').where({ worker: name }).whereNot({ status: 'skipped' }).orderBy('started_at', 'desc').first();
    const lastOk = await db('worker_runs').where({ worker: name, status: 'ok' }).orderBy('started_at', 'desc').first('started_at');
    const stale = !last || t - Number(last.started_at) > every * 3;
    workers.push({ name, every, last, lastOk, stale, meta: last ? j(last.meta_json, {}) : {} });
  }
  const recentRuns = await db('worker_runs').orderBy('started_at', 'desc').limit(25);
  const jobCounts = Object.fromEntries((await db('jobs').groupBy('status').select('status').count({ n: '*' })).map((r) => [r.status, Number(r.n)]));
  const failedJobs = await db('jobs').where({ status: 'failed' }).orderBy('finished_at', 'desc').limit(25);
  const errors = await db('worker_runs').where({ status: 'error' }).orderBy('started_at', 'desc').limit(10);
  const uncertain = await db('outbound_messages as om')
    .leftJoin('mailboxes as mb', 'mb.id', 'om.mailbox_id')
    .leftJoin('campaigns as c', 'c.id', 'om.campaign_id')
    .where('om.status', 'uncertain').orderBy('om.claimed_at', 'desc').limit(50)
    .select('om.id', 'om.to_email', 'om.subject', 'om.claimed_at', 'om.campaign_id', 'mb.email as mailbox_email', 'c.name as campaign_name');
  // --v8-pool-size=2: fewer V8 background threads per run (CloudLinux NPROC counts threads).
  const node = `${process.execPath} --v8-pool-size=2`;
  const root = config.root;
  const logs = config.dirs.logs;
  const cron = [
    `* * * * *    ${node} ${root}/bin/worker.js send     >> ${logs}/cron.log 2>&1`,
    `*/2 * * * *  ${node} ${root}/bin/worker.js inbox    >> ${logs}/cron.log 2>&1`,
    `*/15 * * * * ${node} ${root}/bin/worker.js maintain >> ${logs}/cron.log 2>&1`,
    `10 3 * * *   ${node} ${root}/bin/worker.js health   >> ${logs}/cron.log 2>&1`,
    `40 3 * * *   /bin/sh ${root}/bin/backup.sh >> ${logs}/cron.log 2>&1`,
    `*/5 * * * *  /bin/sh ${root}/bin/watchdog.sh >> ${logs}/cron.log 2>&1`,
  ].join('\n');
  const masked = `${String(config.secrets.cron).slice(0, 4)}••••••••`;
  const curl = ['send', 'inbox', 'maintain', 'health']
    .map((w) => `curl -fsS -X POST -H "X-Cron-Secret: ${masked}" ${config.appUrl}/internal/tick/${w}`).join('\n');
  page(res, 'status', {
    workers, recentRuns, jobCounts, failedJobs, errors, cron, curl, uncertain,
    dbSize: await dbSize(), env: { node: process.version, env: config.env, db: config.db.client, appUrl: config.appUrl, uptime: process.uptime() },
    sending: await getSetting('sending'),
  });
});

router.post('/status/jobs/:id/retry', async (req, res) => {
  const id = idParam(req);
  await db('jobs').where({ id, status: 'failed' }).update({ status: 'queued', attempts: 0, run_at: now(), last_error: null, finished_at: null });
  await audit(req, 'jobs.retry', { entity: 'job', entityId: id });
  flash(req, 'success', 'Job re-queued.');
  res.redirect('/settings/status');
});

router.post('/status/jobs/:id/delete', async (req, res) => {
  const id = idParam(req);
  await db('jobs').where({ id }).whereIn('status', ['failed', 'done']).del();
  await audit(req, 'jobs.delete', { entity: 'job', entityId: id });
  flash(req, 'success', 'Job deleted.');
  res.redirect('/settings/status');
});

/**
 * Resolve a message left 'uncertain' by a crashed send (FR-SND-2):
 *   sent  -> the admin confirmed it was delivered; the sequence continues.
 *   retry -> re-queue it for sending (may duplicate if it actually went out).
 */
router.post('/status/messages/:id/:action', async (req, res) => {
  const id = idParam(req);
  const action = req.params.action;
  if (!['sent', 'retry'].includes(action)) throw new HttpError(404, 'Not found');
  const msg = await db('outbound_messages').where({ id, status: 'uncertain' }).first();
  if (!msg) throw new HttpError(404, 'Message not found or already resolved.');
  const t = now();
  if (action === 'sent') {
    await db('outbound_messages').where({ id }).update({ status: 'sent', sent_at: msg.claimed_at || t, updated_at: t });
    if (msg.campaign_lead_id) {
      await db('campaign_leads').where({ id: msg.campaign_lead_id }).whereIn('status', ['active', 'waiting', 'pending'])
        .update({ next_run_at: t, last_message_id: msg.message_id_header, updated_at: t });
    }
  } else {
    await db('outbound_messages').where({ id }).update({ status: 'queued', claimed_at: null, scheduled_at: t, updated_at: t });
  }
  await audit(req, `messages.uncertain_${action}`, { entity: 'outbound_message', entityId: id });
  flash(req, 'success', action === 'sent' ? 'Marked as sent; the sequence will continue.' : 'Message re-queued for sending.');
  res.redirect('/settings/status');
});

router.post('/status/jobs/clear-failed', async (req, res) => {
  const n = await db('jobs').where({ status: 'failed' }).del();
  await audit(req, 'jobs.clear_failed', { meta: { n } });
  flash(req, 'success', `${n} failed job(s) cleared.`);
  res.redirect('/settings/status');
});

module.exports = router;
