'use strict';
/**
 * Authentication & account routes (FR-AUTH-*):
 *   /setup (first run), /login, /2fa, /logout, /invite/:token, /forgot, /reset/:token, /account/*
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const otplib = require('otplib');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const { db, now, j, js, insertId } = require('../../db');
const config = require('../../config');
const { encrypt, decrypt, randomToken } = require('../../lib/crypto');
const { validZone } = require('../../lib/schedule');
const { audit } = require('../../services/audit');
const { getSetting, setSetting } = require('../../services/settings');
const { sendSystemEmail } = require('../../services/systemMail');
const { HttpError, flash, validate, requireAuth } = require('../../web/middleware');

const router = express.Router();
const PASSWORD_MIN = 10;
const AUTH = { layout: 'auth-layout' };

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    res.status(429);
    return res.page('auth/login', { ...AUTH, title: 'Sign in', email: req.body?.email || '', error: 'Too many attempts. Please wait 15 minutes and try again.' });
  },
});
const resetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false });

const passwordSchema = z.string().min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters`).max(200);

function safeNext(next) {
  const n = String(next || '');
  return n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/';
}

async function userCount() {
  const r = await db('users').count({ n: '*' }).first();
  return Number(r.n);
}

function regenerate(req) {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

async function completeLogin(req, user) {
  const next = req.session.nextUrl;
  await regenerate(req);
  req.session.userId = user.id;
  await db('users').where({ id: user.id }).update({ last_login_at: now() });
  await audit(req, 'auth.login', { entity: 'user', entityId: user.id, userId: user.id });
  return safeNext(next);
}

function verifyTotp(secret, token) {
  const clean = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secret) return false;
  try {
    return otplib.verifySync({ secret, token: clean, epochTolerance: 30 }).valid === true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ first run
router.get('/setup', async (req, res) => {
  if ((await userCount()) > 0) return res.redirect('/login');
  res.page('auth/setup', { ...AUTH, title: 'Set up Mailer', form: {} });
});

router.post('/setup', async (req, res) => {
  if ((await userCount()) > 0) return res.redirect('/login');
  const schema = z.object({
    name: z.string().trim().min(1, 'Name is required').max(120),
    email: z.string().trim().toLowerCase().email('Enter a valid email'),
    password: passwordSchema,
    company_name: z.string().trim().max(120).optional().default(''),
    timezone: z.string().trim().optional().default('UTC'),
  });
  const r = schema.safeParse(req.body);
  if (!r.success) {
    return res.status(422).page('auth/setup', { ...AUTH, title: 'Set up Mailer', form: req.body, error: r.error.issues[0].message });
  }
  const d = r.data;
  const t = now();
  const id = await insertId('users', {
    email: d.email, name: d.name, password_hash: await bcrypt.hash(d.password, 12), role: 'admin', is_owner: 1, is_active: 1,
    timezone: validZone(d.timezone) ? d.timezone : 'UTC', created_at: t, updated_at: t,
  });
  const general = await getSetting('general');
  await setSetting('general', { ...general, company_name: d.company_name || general.company_name, default_timezone: validZone(d.timezone) ? d.timezone : general.default_timezone });
  await audit(req, 'auth.setup', { entity: 'user', entityId: id, userId: id });
  await regenerate(req);
  req.session.userId = id;
  flash(req, 'success', 'Welcome! Start by connecting a mailbox.');
  res.redirect('/mailboxes/new');
});

// ------------------------------------------------------------------ login / logout
router.get('/login', async (req, res) => {
  if ((await userCount()) === 0) return res.redirect('/setup');
  if (req.user) return res.redirect('/');
  if (req.query.next) req.session.nextUrl = safeNext(req.query.next);
  res.page('auth/login', { ...AUTH, title: 'Sign in', email: '' });
});

router.post('/login', loginLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = email ? await db('users').where({ email }).first() : null;
  // Always run bcrypt to keep timing uniform.
  const ok = await bcrypt.compare(password, user?.password_hash || '$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
  if (!user || !ok || !user.is_active || !user.password_hash) {
    await audit(req, 'auth.login_failed', { meta: { email } });
    res.status(401);
    return res.page('auth/login', { ...AUTH, title: 'Sign in', email, error: 'Incorrect email or password.' });
  }
  if (user.totp_enabled) {
    req.session.pending2fa = user.id;
    return res.redirect('/2fa');
  }
  const next = await completeLogin(req, user);
  res.redirect(next);
});

router.get('/2fa', (req, res) => {
  if (!req.session.pending2fa) return res.redirect('/login');
  res.page('auth/2fa', { ...AUTH, title: 'Two-factor authentication' });
});

router.post('/2fa', loginLimiter, async (req, res) => {
  const uid = req.session.pending2fa;
  if (!uid) return res.redirect('/login');
  const user = await db('users').where({ id: uid, is_active: 1 }).first();
  if (!user || !verifyTotp(decrypt(user.totp_secret_enc), req.body.code)) {
    res.status(401);
    return res.page('auth/2fa', { ...AUTH, title: 'Two-factor authentication', error: 'Invalid code. Try again.' });
  }
  delete req.session.pending2fa;
  const next = await completeLogin(req, user);
  res.redirect(next);
});

router.post('/logout', async (req, res) => {
  if (req.user) await audit(req, 'auth.logout');
  req.session.destroy(() => {
    res.clearCookie('mailer.sid');
    res.redirect('/login');
  });
});

// ------------------------------------------------------------------ invitations
async function inviteUser(token) {
  if (!token) return null;
  const u = await db('users').where({ invite_token: token }).first();
  if (!u || !u.invite_expires_at || Number(u.invite_expires_at) < now()) return null;
  return u;
}

router.get('/invite/:token', async (req, res) => {
  const u = await inviteUser(req.params.token);
  if (!u) return res.status(410).page('auth/message', { ...AUTH, title: 'Invitation expired', heading: 'Invitation expired', message: 'This invitation link is invalid or has expired. Ask an admin to send a new one.' });
  res.page('auth/invite', { ...AUTH, title: 'Accept invitation', invitee: u, token: req.params.token });
});

router.post('/invite/:token', async (req, res) => {
  const u = await inviteUser(req.params.token);
  if (!u) return res.redirect(`/invite/${encodeURIComponent(req.params.token)}`);
  const r = z.object({ name: z.string().trim().min(1, 'Name is required').max(120), password: passwordSchema }).safeParse(req.body);
  if (!r.success) {
    return res.status(422).page('auth/invite', { ...AUTH, title: 'Accept invitation', invitee: u, token: req.params.token, error: r.error.issues[0].message });
  }
  await db('users').where({ id: u.id }).update({
    name: r.data.name, password_hash: await bcrypt.hash(r.data.password, 12), invite_token: null, invite_expires_at: null,
    is_active: 1, updated_at: now(),
  });
  await audit(req, 'auth.invite_accepted', { entity: 'user', entityId: u.id, userId: u.id });
  await regenerate(req);
  req.session.userId = u.id;
  flash(req, 'success', 'Your account is ready.');
  res.redirect('/');
});

// ------------------------------------------------------------------ password reset
router.get('/forgot', (req, res) => res.page('auth/forgot', { ...AUTH, title: 'Reset password' }));

router.post('/forgot', resetLimiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = email ? await db('users').where({ email, is_active: 1 }).first() : null;
  let sent = false;
  if (u && u.password_hash) {
    const token = randomToken(32);
    await db('users').where({ id: u.id }).update({ reset_token: token, reset_expires_at: now() + 3600000 });
    try {
      sent = await sendSystemEmail({
        to: u.email,
        subject: 'Reset your Mailer password',
        text: `Hi ${u.name || ''},\n\nUse this link to set a new password (valid for 1 hour):\n${config.appUrl}/reset/${token}\n\nIf you did not request this, you can ignore this email.`,
      });
    } catch { sent = false; }
    await audit(req, 'auth.reset_requested', { entity: 'user', entityId: u.id, userId: u.id, meta: { sent } });
  }
  res.page('auth/message', {
    ...AUTH, title: 'Check your email', heading: 'Check your email',
    message: 'If an account exists for that address, a reset link has been sent. If no system mailbox is configured, ask an admin to reset your password from Settings → Team.',
  });
});

router.get('/reset/:token', async (req, res) => {
  const u = await db('users').where({ reset_token: req.params.token }).first();
  if (!u || Number(u.reset_expires_at) < now()) return res.status(410).page('auth/message', { ...AUTH, title: 'Link expired', heading: 'Link expired', message: 'This reset link is invalid or has expired.' });
  res.page('auth/reset', { ...AUTH, title: 'Choose a new password', token: req.params.token });
});

router.post('/reset/:token', async (req, res) => {
  const u = await db('users').where({ reset_token: req.params.token }).first();
  if (!u || Number(u.reset_expires_at) < now()) return res.redirect(`/reset/${encodeURIComponent(req.params.token)}`);
  const r = passwordSchema.safeParse(req.body.password);
  if (!r.success || req.body.password !== req.body.password_confirm) {
    return res.status(422).page('auth/reset', { ...AUTH, title: 'Choose a new password', token: req.params.token, error: r.success ? 'Passwords do not match.' : r.error.issues[0].message });
  }
  await db('users').where({ id: u.id }).update({ password_hash: await bcrypt.hash(r.data, 12), reset_token: null, reset_expires_at: null, updated_at: now() });
  await db('sessions').where('sess', 'like', `%"userId":${u.id}%`).del();
  await audit(req, 'auth.password_reset', { entity: 'user', entityId: u.id, userId: u.id });
  flash(req, 'success', 'Password updated. Please sign in.');
  res.redirect('/login');
});

// ------------------------------------------------------------------ 2FA enforcement (FR-AUTH-6)
async function enforce2fa(req, res, next) {
  if (!req.user || req.user.totp_enabled) return next();
  if (/^\/(account|logout)/.test(req.path)) return next();
  const security = await getSetting('security');
  if (!security.require_2fa) return next();
  flash(req, 'warning', 'Your administrator requires two-factor authentication. Please enable it to continue.');
  return res.redirect('/account#security');
}

// ------------------------------------------------------------------ account
const NOTIF_TYPES = [
  ['reply_interested', 'Interested / meeting replies'],
  ['mailbox_error', 'Mailbox errors & auto-pauses'],
  ['blacklist', 'Blacklist listings'],
  ['health_warning', 'Deliverability warnings'],
  ['campaign_completed', 'Campaign completed'],
  ['import_done', 'Import finished / failed'],
];

router.get('/account', requireAuth, async (req, res) => {
  let qr = null;
  let pendingSecret = null;
  if (req.session.totpSetupSecret && !req.user.totp_enabled) {
    pendingSecret = req.session.totpSetupSecret;
    const uri = otplib.generateURI({ secret: pendingSecret, label: req.user.email, issuer: 'Mailer' });
    qr = await QRCode.toDataURL(uri, { margin: 1, width: 200 });
  }
  res.page('auth/account', {
    title: 'Account & security', qr, pendingSecret, prefs: j(req.user.notif_prefs_json, {}), notifTypes: NOTIF_TYPES,
  });
});

router.post('/account/profile', requireAuth, async (req, res) => {
  const d = validate(z.object({ name: z.string().trim().min(1).max(120), timezone: z.string().trim().optional().default('') }), req.body);
  await db('users').where({ id: req.user.id }).update({ name: d.name, timezone: validZone(d.timezone) ? d.timezone : null, updated_at: now() });
  flash(req, 'success', 'Profile saved.');
  res.redirect('/account');
});

router.post('/account/password', requireAuth, async (req, res) => {
  const ok = await bcrypt.compare(String(req.body.current_password || ''), req.user.password_hash || '');
  if (!ok) throw new HttpError(422, 'Current password is incorrect.');
  const pw = validate(passwordSchema, req.body.new_password);
  if (pw !== req.body.confirm_password) throw new HttpError(422, 'New passwords do not match.');
  await db('users').where({ id: req.user.id }).update({ password_hash: await bcrypt.hash(pw, 12), updated_at: now() });
  await audit(req, 'auth.password_changed');
  flash(req, 'success', 'Password changed.');
  res.redirect('/account');
});

router.post('/account/2fa/start', requireAuth, (req, res) => {
  req.session.totpSetupSecret = otplib.generateSecret();
  res.redirect('/account#security');
});

router.post('/account/2fa/enable', requireAuth, async (req, res) => {
  const secret = req.session.totpSetupSecret;
  if (!secret) return res.redirect('/account');
  if (!verifyTotp(secret, req.body.code)) {
    flash(req, 'error', 'That code did not match. Check your authenticator app clock and try again.');
    return res.redirect('/account#security');
  }
  await db('users').where({ id: req.user.id }).update({ totp_secret_enc: encrypt(secret), totp_enabled: 1, updated_at: now() });
  delete req.session.totpSetupSecret;
  await audit(req, 'auth.2fa_enabled');
  flash(req, 'success', 'Two-factor authentication enabled.');
  res.redirect('/account#security');
});

router.post('/account/2fa/disable', requireAuth, async (req, res) => {
  const ok = await bcrypt.compare(String(req.body.password || ''), req.user.password_hash || '');
  if (!ok) throw new HttpError(422, 'Password is incorrect.');
  const security = await getSetting('security');
  if (security.require_2fa) throw new HttpError(422, 'Two-factor authentication is required by your administrator.');
  await db('users').where({ id: req.user.id }).update({ totp_secret_enc: null, totp_enabled: 0, updated_at: now() });
  await audit(req, 'auth.2fa_disabled');
  flash(req, 'success', 'Two-factor authentication disabled.');
  res.redirect('/account#security');
});

router.post('/account/notifications', requireAuth, async (req, res) => {
  const email = {};
  for (const [key] of NOTIF_TYPES) email[key] = req.body[`email_${key}`] === 'on';
  if (email.reply_interested) email.reply_meeting = true;
  if (email.import_done) email.import_failed = true;
  const prefs = { email, digest: req.body.digest === 'on' };
  await db('users').where({ id: req.user.id }).update({ notif_prefs_json: js(prefs), updated_at: now() });
  flash(req, 'success', 'Notification preferences saved.');
  res.redirect('/account#notifications');
});

router.enforce2fa = enforce2fa;
module.exports = router;
