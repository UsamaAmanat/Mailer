'use strict';
/**
 * /deliverability — domain health, DNS fixes, tracking domains, blacklists, warm-up,
 * seed accounts, inbox placement tests and the email validation tool.
 * Everyone signed in can view; admins make changes.
 */
const express = require('express');
const { z } = require('zod');
const { db, now, j, js, insertId } = require('../../db');
const config = require('../../config');
const { encrypt, randomToken } = require('../../lib/crypto');
const { normalizeEmail, isValidEmail } = require('../../lib/email');
const { audit } = require('../../services/audit');
const { enqueue } = require('../../services/jobs');
const { getSetting, setSetting } = require('../../services/settings');
const { testImap } = require('../../services/mail');
const { mailboxIdsForUser } = require('../../services/access');
const { HttpError, flash, requireAdmin, idParam, validate } = require('../../web/middleware');
const health = require('./health');
const blacklist = require('./blacklist');
const placement = require('./placement');
const { validateEmail, REASON_TEXT } = require('./validation');
const { warmupQuota, rampDay, warmupSummary } = require('./warmup');
const { domainMailboxIds } = require('./domains');

const router = express.Router();
const STYLES = ['/public/css/deliverability.css'];
const SCRIPTS = ['/public/js/deliverability.js'];
const page = (extra) => ({ styles: STYLES, scripts: SCRIPTS, ...extra });

async function loadDomain(req) {
  const d = await db('domains').where({ id: idParam(req) }).first();
  if (!d) throw new HttpError(404, 'Domain not found.');
  return d;
}

async function visibleMailboxes(user) {
  const ids = await mailboxIdsForUser(user);
  const q = db('mailboxes').orderBy('email');
  if (ids !== null) q.whereIn('id', ids.length ? ids : [-1]);
  return q;
}

// ------------------------------------------------------------------ overview
router.get('/', async (req, res) => {
  const mailboxes = await visibleMailboxes(req.user);
  const domainIds = [...new Set(mailboxes.map((m) => Number(m.domain_id)).filter(Boolean))];
  const domains = domainIds.length ? await db('domains').whereIn('id', domainIds).orderBy('name') : [];
  const cards = domains.map((d) => {
    const dns = j(d.dns_json, null);
    const bl = health.blacklistSummary(j(d.blacklist_json, null));
    const mbs = mailboxes.filter((m) => Number(m.domain_id) === Number(d.id));
    return { domain: d, dns, bl, mailboxes: mbs, warmupOn: mbs.filter((m) => m.warmup_enabled).length };
  });
  const seeds = await db('seed_accounts').where({ is_active: 1 }).count({ n: '*' }).first();
  const tests = await db('placement_tests').orderBy('created_at', 'desc').limit(5);
  return res.page('deliverability/index', page({ title: 'Deliverability', cards, seedCount: Number(seeds.n), tests, section: 'overview' }));
});

router.post('/check-all', requireAdmin, async (req, res) => {
  const domains = await db('domains').whereExists(db('mailboxes').whereRaw('mailboxes.domain_id = domains.id').select(db.raw('1'))).select('id');
  for (const d of domains) {
    await enqueue('dns.check', { domainId: d.id });
    await enqueue('blacklist.check', { domainId: d.id });
  }
  flash(req, 'success', `Checks queued for ${domains.length} domain(s). Results appear within a minute or two.`);
  res.redirect('/deliverability');
});

// ------------------------------------------------------------------ domain detail
router.get('/domains/:id', async (req, res) => {
  const d = await loadDomain(req);
  const ids = await domainMailboxIds(d.id);
  const visible = await mailboxIdsForUser(req.user);
  if (visible !== null && !ids.some((id) => visible.includes(id))) throw new HttpError(404, 'Domain not found.');
  const mailboxes = await db('mailboxes').whereIn('id', ids.length ? ids : [-1]).orderBy('email');
  const dns = j(d.dns_json, null);
  const score = health.computeHealthScore(await health.scoreInputs(d, ids));
  const history = await db('dns_checks').where({ domain_id: d.id }).orderBy('checked_at', 'desc').limit(10).select('id', 'score', 'checked_at');
  const tests = await db('placement_tests').whereIn('mailbox_id', ids.length ? ids : [-1]).orderBy('created_at', 'desc').limit(5);
  const seedCount = Number((await db('seed_accounts').where({ is_active: 1 }).whereIn('purpose', ['placement', 'both']).count({ n: '*' }).first()).n);
  return res.page('deliverability/domain', page({
    title: d.name, d, dns, score, bl: health.blacklistSummary(j(d.blacklist_json, null)), blRaw: j(d.blacklist_json, null),
    mailboxes, history, tests, seedCount, appHost: config.appHost, section: 'overview',
  }));
});

router.post('/domains/:id/check', requireAdmin, async (req, res) => {
  const d = await loadDomain(req);
  try {
    await health.runDnsCheckJob({ domainId: d.id });
    flash(req, 'success', 'DNS checks complete.');
  } catch (err) {
    flash(req, 'error', `DNS check failed: ${err.message}`);
  }
  await enqueue('blacklist.check', { domainId: d.id });
  res.redirect(`/deliverability/domains/${d.id}`);
});

router.post('/domains/:id/settings', requireAdmin, async (req, res) => {
  const d = await loadDomain(req);
  const data = validate(z.object({
    dkim_selector: z.string().trim().regex(/^[A-Za-z0-9._-]{1,63}$/, 'Invalid DKIM selector').default('x'),
    daily_cap: z.coerce.number().int().min(0).max(100000).default(0),
    sending_ip: z.string().trim().refine((v) => v === '' || require('net').isIPv4(v), 'Sending IP must be an IPv4 address').default(''),
  }), req.body);
  await db('domains').where({ id: d.id }).update({ dkim_selector: data.dkim_selector, daily_cap: data.daily_cap, sending_ip: data.sending_ip || null, updated_at: now() });
  await audit(req, 'domain.updated', { entity: 'domain', entityId: d.id, meta: data });
  flash(req, 'success', 'Domain settings saved. Re-run checks to update results.');
  res.redirect(`/deliverability/domains/${d.id}`);
});

router.post('/domains/:id/tracking', requireAdmin, async (req, res) => {
  const d = await loadDomain(req);
  const host = String(req.body.tracking_host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (host && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) throw new HttpError(422, 'Enter a hostname like track.yourdomain.com');
  if (host) {
    const clash = await db('domains').where({ tracking_host: host }).whereNot({ id: d.id }).first();
    if (clash) throw new HttpError(422, `${host} is already used by ${clash.name}.`);
  }
  await db('domains').where({ id: d.id }).update({
    tracking_host: host || null, tracking_verify_token: host ? (host === d.tracking_host && d.tracking_verify_token ? d.tracking_verify_token : randomToken(18)) : null,
    tracking_verified_at: host && host === d.tracking_host ? d.tracking_verified_at : null, updated_at: now(),
  });
  await audit(req, 'domain.tracking_set', { entity: 'domain', entityId: d.id, meta: { host } });
  flash(req, 'success', host ? 'Tracking domain saved. Point its DNS to this server, enable SSL, then click Verify.' : 'Custom tracking domain removed.');
  res.redirect(`/deliverability/domains/${d.id}#tracking`);
});

/**
 * Verify a tracking host by fetching https://host/.well-known/mailer-verify (FR-TD-3).
 * @param {object} d domain row
 * @param {Function} [fetchFn] injectable fetch
 */
async function verifyTrackingHost(d, fetchFn = fetch) {
  if (!d.tracking_host || !d.tracking_verify_token) return { ok: false, error: 'No tracking host configured.' };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetchFn(`https://${d.tracking_host}/.well-known/mailer-verify`, { signal: ctrl.signal, redirect: 'manual' });
    clearTimeout(timer);
    const text = (await r.text()).trim();
    if (r.status !== 200) return { ok: false, error: `HTTP ${r.status} from ${d.tracking_host}. Make sure the host routes to this app.` };
    if (text !== d.tracking_verify_token) return { ok: false, error: 'The host responded but returned a different token — it may point to another site.' };
    return { ok: true };
  } catch (err) {
    const cause = err.cause?.code || err.code || err.name;
    return { ok: false, error: `Could not reach https://${d.tracking_host} (${cause || err.message}). Check DNS and that an SSL certificate is installed.` };
  }
}

router.post('/domains/:id/tracking/verify', requireAdmin, async (req, res) => {
  const d = await loadDomain(req);
  const r = await verifyTrackingHost(d);
  if (r.ok) {
    await db('domains').where({ id: d.id }).update({ tracking_verified_at: now(), updated_at: now() });
    await audit(req, 'domain.tracking_verified', { entity: 'domain', entityId: d.id });
    flash(req, 'success', `${d.tracking_host} verified. Tracked links will use it.`);
  } else {
    flash(req, 'error', r.error);
  }
  res.redirect(`/deliverability/domains/${d.id}#tracking`);
});

router.post('/domains/:id/auth-test', requireAdmin, async (req, res) => {
  const d = await loadDomain(req);
  const mb = await db('mailboxes').where({ domain_id: d.id }).whereNotIn('status', ['disabled']).orderBy('id').first();
  if (!mb) throw new HttpError(422, 'This domain has no usable mailbox.');
  const id = await placement.createPlacementTest({ mailboxId: mb.id, userId: req.user.id, kind: 'auth' });
  flash(req, 'success', 'Live authentication test started. Results arrive in a few minutes.');
  res.redirect(`/deliverability/placement/${id}`);
});

// ------------------------------------------------------------------ blacklists
router.get('/blacklists', async (req, res) => {
  const mailboxes = await visibleMailboxes(req.user);
  const domainIds = [...new Set(mailboxes.map((m) => Number(m.domain_id)).filter(Boolean))];
  const domains = domainIds.length ? await db('domains').whereIn('id', domainIds).orderBy('name') : [];
  const lists = await blacklist.getLists();
  const targets = [];
  for (const d of domains) {
    const bl = j(d.blacklist_json, null);
    if (bl) targets.push({ domain: d, bl });
  }
  const history = await db('blacklist_checks').where({ listed: 1 }).orderBy('checked_at', 'desc').limit(25);
  return res.page('deliverability/blacklists', page({ title: 'Blacklists', domains, targets, lists, history, section: 'blacklists' }));
});

router.post('/blacklists/run', requireAdmin, async (req, res) => {
  await enqueue('blacklist.check', {});
  flash(req, 'success', 'Blacklist check queued. Results appear within a minute or two.');
  res.redirect('/deliverability/blacklists');
});

router.post('/blacklists/lists', requireAdmin, async (req, res) => {
  const current = await blacklist.getLists();
  const enabled = new Set([].concat(req.body.enabled || []));
  let lists = current.map((l) => ({ ...l, enabled: enabled.has(l.key) }));
  const zone = String(req.body.custom_zone || '').trim().toLowerCase();
  if (zone) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(zone)) throw new HttpError(422, 'Invalid DNSBL zone.');
    const type = req.body.custom_type === 'domain' ? 'domain' : 'ip';
    const key = `custom_${zone.replace(/[^a-z0-9]/g, '_')}`;
    if (!lists.some((l) => l.key === key)) lists.push({ key, name: String(req.body.custom_name || zone).slice(0, 60), zone, type, major: false, enabled: true, custom: true });
  }
  if (req.body.remove) lists = lists.filter((l) => !(l.custom && l.key === req.body.remove));
  await setSetting('blacklist_lists', lists);
  await audit(req, 'blacklist.lists_updated', { meta: { enabled: lists.filter((l) => l.enabled).map((l) => l.key) } });
  flash(req, 'success', 'Blacklist settings saved.');
  res.redirect('/deliverability/blacklists');
});

router.post('/blacklists/reset', requireAdmin, async (req, res) => {
  await setSetting('blacklist_lists', null);
  flash(req, 'success', 'Restored the default blacklist set.');
  res.redirect('/deliverability/blacklists');
});

// ------------------------------------------------------------------ warm-up
router.get('/warmup', async (req, res) => {
  const mailboxes = (await visibleMailboxes(req.user)).filter((m) => m.status !== 'disabled');
  const summary = await warmupSummary(mailboxes.map((m) => Number(m.id)));
  const t = now();
  const rows = mailboxes.map((m) => ({ ...m, quota: warmupQuota(m, t), day: rampDay(m, t), s: summary.get(Number(m.id)) }));
  const ids = mailboxes.map((m) => Number(m.id));
  const recent = await db('warmup_messages as w').leftJoin('mailboxes as m', 'm.id', 'w.from_mailbox_id')
    .whereIn('w.from_mailbox_id', ids.length ? ids : [-1]).orderBy('w.sent_at', 'desc').limit(20)
    .select('w.*', 'm.email as from_email');
  const seeds = await db('seed_accounts').where({ is_active: 1 }).whereIn('purpose', ['warmup', 'both']).count({ n: '*' }).first();
  const totals = rows.reduce((a, r) => ({ sent: a.sent + r.s.sent, inbox: a.inbox + r.s.inbox, spam: a.spam + r.s.spam, on: a.on + (r.warmup_enabled ? 1 : 0) }), { sent: 0, inbox: 0, spam: 0, on: 0 });
  return res.page('deliverability/warmup', page({ title: 'Warm-up', rows, recent, seedCount: Number(seeds.n), totals, section: 'warmup' }));
});

router.post('/warmup/:id', requireAdmin, async (req, res) => {
  const id = idParam(req);
  const mb = await db('mailboxes').where({ id }).first();
  if (!mb) throw new HttpError(404, 'Mailbox not found.');
  const enable = req.body.enabled === '1';
  const target = Math.min(100, Math.max(1, parseInt(req.body.target, 10) || mb.warmup_daily_target));
  await db('mailboxes').where({ id }).update({
    warmup_enabled: enable ? 1 : 0, warmup_daily_target: target,
    warmup_started_at: enable ? (mb.warmup_started_at || now()) : null, updated_at: now(),
  });
  await audit(req, enable ? 'warmup.enabled' : 'warmup.disabled', { entity: 'mailbox', entityId: id });
  flash(req, 'success', `Warm-up ${enable ? 'enabled' : 'disabled'} for ${mb.email}.`);
  res.redirect('/deliverability/warmup');
});

// ------------------------------------------------------------------ seed accounts
const SEED_PRESETS = {
  gmail: { imap_host: 'imap.gmail.com', imap_port: 993 },
  yahoo: { imap_host: 'imap.mail.yahoo.com', imap_port: 993 },
  outlook: { imap_host: 'outlook.office365.com', imap_port: 993 },
  other: {},
};

router.get('/seeds', async (req, res) => {
  const seeds = await db('seed_accounts').orderBy('provider').orderBy('email');
  return res.page('deliverability/seeds', page({ title: 'Seed accounts', seeds: seeds.map(({ imap_pass_enc, ...s }) => s), presets: SEED_PRESETS, section: 'seeds' }));
});

router.post('/seeds', requireAdmin, async (req, res) => {
  const data = validate(z.object({
    provider: z.enum(['gmail', 'yahoo', 'outlook', 'other']),
    email: z.string().trim().toLowerCase().email(),
    password: z.string().min(1, 'App password is required'),
    imap_host: z.string().trim().optional().default(''),
    imap_port: z.coerce.number().int().min(1).max(65535).optional(),
    purpose: z.enum(['warmup', 'placement', 'both']).default('both'),
  }), req.body);
  if (data.provider === 'outlook') throw new HttpError(422, 'Outlook.com/Hotmail disabled password (basic-auth) IMAP; OAuth2 is required and not yet supported. Use Gmail or Yahoo seeds.');
  const preset = SEED_PRESETS[data.provider];
  const host = data.imap_host || preset.imap_host;
  if (!host) throw new HttpError(422, 'IMAP host is required for other providers.');
  if (await db('seed_accounts').where({ email: data.email }).first()) throw new HttpError(422, 'That seed account already exists.');
  const t = now();
  const id = await insertId('seed_accounts', {
    provider: data.provider, email: data.email, imap_host: host, imap_port: data.imap_port || preset.imap_port || 993, imap_secure: 1,
    imap_user: data.email, imap_pass_enc: encrypt(data.password), purpose: data.purpose, is_active: 1, created_at: t, updated_at: t,
  });
  await audit(req, 'seed.created', { entity: 'seed', entityId: id, meta: { email: data.email } });
  const seed = await db('seed_accounts').where({ id }).first();
  const r = await testImap(seed);
  await db('seed_accounts').where({ id }).update({ last_error: r.ok ? null : r.error, updated_at: now() });
  flash(req, r.ok ? 'success' : 'warning', r.ok ? `${data.email} connected.` : `Saved, but IMAP login failed: ${r.error}`);
  res.redirect('/deliverability/seeds');
});

router.post('/seeds/:id/test', requireAdmin, async (req, res) => {
  const seed = await db('seed_accounts').where({ id: idParam(req) }).first();
  if (!seed) throw new HttpError(404, 'Seed not found.');
  const r = await testImap(seed);
  await db('seed_accounts').where({ id: seed.id }).update({ last_error: r.ok ? null : r.error, updated_at: now() });
  flash(req, r.ok ? 'success' : 'error', r.ok ? `${seed.email}: IMAP connection OK.` : `${seed.email}: ${r.error}`);
  res.redirect('/deliverability/seeds');
});

router.post('/seeds/:id/toggle', requireAdmin, async (req, res) => {
  const seed = await db('seed_accounts').where({ id: idParam(req) }).first();
  if (!seed) throw new HttpError(404, 'Seed not found.');
  await db('seed_accounts').where({ id: seed.id }).update({ is_active: seed.is_active ? 0 : 1, updated_at: now() });
  res.redirect('/deliverability/seeds');
});

router.post('/seeds/:id/delete', requireAdmin, async (req, res) => {
  const seed = await db('seed_accounts').where({ id: idParam(req) }).first();
  if (!seed) throw new HttpError(404, 'Seed not found.');
  await db('seed_accounts').where({ id: seed.id }).del();
  await audit(req, 'seed.deleted', { entity: 'seed', entityId: seed.id, meta: { email: seed.email } });
  flash(req, 'success', `${seed.email} removed.`);
  res.redirect('/deliverability/seeds');
});

// ------------------------------------------------------------------ placement tests
router.get('/placement', async (req, res) => {
  const mailboxes = (await visibleMailboxes(req.user)).filter((m) => m.status !== 'disabled');
  const ids = mailboxes.map((m) => Number(m.id));
  const tests = await db('placement_tests as t').leftJoin('mailboxes as m', 'm.id', 't.mailbox_id')
    .whereIn('t.mailbox_id', ids.length ? ids : [-1]).orderBy('t.created_at', 'desc').limit(50).select('t.*', 'm.email as mailbox_email');
  const steps = await db('sequence_nodes as n').join('campaigns as c', 'c.id', 'n.campaign_id').where('n.type', 'email')
    .whereNot('c.status', 'archived').orderBy('c.name').orderBy('n.position').select('n.id', 'n.config_json', 'c.id as campaign_id', 'c.name as campaign_name');
  const seeds = await db('seed_accounts').where({ is_active: 1 }).whereIn('purpose', ['placement', 'both']);
  return res.page('deliverability/placement', page({
    title: 'Placement tests', mailboxes, tests: tests.map((t) => ({ ...t, summary: j(t.summary_json, {}) })),
    steps: steps.map((s) => ({ ...s, step: j(s.config_json, {}).step_number || '?' })), seeds, section: 'placement',
    defaults: { subject: placement.DEFAULT_SUBJECT, body: placement.DEFAULT_BODY },
  }));
});

router.post('/placement', requireAdmin, async (req, res) => {
  const mailboxId = Number(req.body.mailbox_id);
  const node = req.body.node_id ? await db('sequence_nodes').where({ id: Number(req.body.node_id), type: 'email' }).first() : null;
  try {
    const id = await placement.createPlacementTest({
      mailboxId, campaignId: node?.campaign_id || null, nodeId: node?.id || null,
      subject: String(req.body.subject || '').slice(0, 300), body: String(req.body.body || '').slice(0, 20000), userId: req.user.id,
    });
    await audit(req, 'placement.started', { entity: 'placement_test', entityId: id });
    flash(req, 'success', 'Placement test started. Results arrive in about 3–10 minutes.');
    res.redirect(`/deliverability/placement/${id}`);
  } catch (err) {
    if (!err.expose) throw err;
    flash(req, 'error', err.message);
    res.redirect('/deliverability/placement');
  }
});

router.get('/placement/:id', async (req, res) => {
  const test = await db('placement_tests').where({ id: idParam(req) }).first();
  if (!test) throw new HttpError(404, 'Test not found.');
  const mailbox = await db('mailboxes').where({ id: test.mailbox_id }).first();
  const results = await db('placement_results as r').leftJoin('seed_accounts as s', 's.id', 'r.seed_id')
    .where('r.test_id', test.id).orderBy('r.provider').select('r.*', 's.email as seed_email');
  return res.page('deliverability/placement_show', page({
    title: 'Placement test', test, summary: j(test.summary_json, {}), mailbox,
    results: results.map((r) => ({ ...r, auth: j(r.auth_json, {}) })), section: 'placement',
    refresh: ['queued', 'sent', 'collecting'].includes(test.status),
  }));
});

// ------------------------------------------------------------------ validation tool
router.get('/validate', (req, res) => {
  return res.page('deliverability/validate', page({ title: 'Email validation', results: null, input: '', reasons: REASON_TEXT, section: 'validate' }));
});

router.post('/validate', async (req, res) => {
  const input = String(req.body.emails || '');
  const emails = [...new Set(input.split(/[\s,;]+/).map(normalizeEmail).filter(Boolean))].slice(0, 5000);
  if (!emails.length) throw new HttpError(422, 'Paste at least one email address.');
  const probe = req.body.smtp_probe === 'on' && req.user.role === 'admin';
  if (emails.length > 50) {
    await enqueue('validation.run', { emails, smtpProbe: probe });
    flash(req, 'success', `${emails.length} addresses queued for validation. Results are saved to the cache and matching leads.`);
    return res.redirect('/deliverability/validate');
  }
  const results = [];
  for (const e of emails) results.push({ email: e, ...(await validateEmail(e, { smtpProbe: probe, useCache: req.body.fresh !== 'on' })) });
  const counts = results.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  return res.page('deliverability/validate', page({ title: 'Email validation', results, counts, input, reasons: REASON_TEXT, section: 'validate', isEmail: isValidEmail }));
});

router.verifyTrackingHost = verifyTrackingHost;
module.exports = router;
