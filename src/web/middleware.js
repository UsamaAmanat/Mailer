'use strict';
/**
 * Request middleware & response helpers shared by all routes.
 *
 * Route handler conventions (Express 5: async errors propagate automatically):
 *   res.page('campaigns/index', { title, ...locals })   full page in layout
 *   res.page('auth/login', { layout: 'auth-layout' })    alt layout
 *   res.partial('inbox/_list', locals)                   fragment (htmx)
 *   flash(req, 'success'|'error'|'info'|'warning', msg)
 *   throw new HttpError(404, 'Not found')
 *   const data = validate(zodSchema, req.body)           -> throws 422 HttpError
 *   back(req, res, fallback)                             redirect to referrer
 */
const path = require('path');
const { db } = require('../db');
const config = require('../config');
const h = require('./helpers');
const { mailboxIdsForUser, isAdmin, canWrite } = require('../services/access');

class HttpError extends Error {
  constructor(status, message, { expose = true } = {}) {
    super(message);
    this.status = status;
    this.expose = expose;
  }
}

function flash(req, type, message) {
  if (!req.session) return;
  req.session.flash = req.session.flash || [];
  req.session.flash.push({ type, message: String(message) });
}

function back(req, res, fallback = '/') {
  const ref = req.get('referer');
  if (ref) {
    try {
      const u = new URL(ref);
      if (u.host === req.get('host')) return res.redirect(u.pathname + u.search);
    } catch { /* ignore */ }
  }
  return res.redirect(fallback);
}

/** Validate with a zod schema; throws a 422 HttpError with readable messages. */
function validate(schema, data) {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const msg = r.error.issues.map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`).join('; ');
  throw new HttpError(422, msg);
}

/** Attach res.page / res.partial and common locals. */
function viewHelpers(app) {
  return (req, res, next) => {
    res.locals.h = h;
    res.locals.currentPath = req.path;
    res.locals.query = req.query || {};
    res.locals.appUrl = config.appUrl;
    res.locals.styles = [];
    res.locals.scripts = [];
    res.locals.isHtmx = req.get('HX-Request') === 'true';

    const renderView = (view, data) => new Promise((resolve, reject) => {
      app.render(view, data, (err, html) => (err ? reject(err) : resolve(html)));
    });

    // Render failures are forwarded to the error handler even when a route
    // forgets to `return`/`await` res.page(), so a request can never hang.
    const forward = (err) => {
      if (res.headersSent) return;
      if (res.locals.__renderFailed) {
        res.status(500).type('text').send('Internal error');
        return;
      }
      res.locals.__renderFailed = true;
      if (typeof req.next === 'function') req.next(err);
      else res.status(500).type('text').send('Internal error');
    };

    res.page = (view, locals = {}) => (async () => {
      const data = { ...res.locals, ...locals };
      if (req.session?.flash?.length) {
        data.flash = req.session.flash;
        req.session.flash = [];
      } else data.flash = [];
      const body = await renderView(view, data);
      if (locals.layout === false) return res.send(body);
      const layout = locals.layout || 'layout';
      const html = await renderView(layout, { ...data, body });
      return res.send(html);
    })().catch(forward);

    res.partial = (view, locals = {}) => renderView(view, { ...res.locals, ...locals })
      .then((html) => res.send(html))
      .catch(forward);
    next();
  };
}

/** Load the logged-in user (if any) into req.user / res.locals.user. */
async function loadUser(req, res, next) {
  res.locals.user = null;
  const id = req.session?.userId;
  if (id && !req.session.pending2fa) {
    const user = await db('users').where({ id, is_active: 1 }).first();
    if (user) {
      req.user = user;
      res.locals.user = user;
      res.locals.isAdmin = isAdmin(user);
      res.locals.canWrite = canWrite(user);
    } else {
      delete req.session.userId;
    }
  }
  next();
}

/** Nav badge counts (unread inbox threads, unread notifications). */
async function navCounts(req, res, next) {
  res.locals.nav = { inboxUnread: 0, notifications: 0 };
  if (!req.user) return next();
  try {
    const ids = await mailboxIdsForUser(req.user);
    // bounce notifications are only shown under the Bounce category, not counted as unread mail
    const tq = db('threads').where({ status: 'unread' }).where((w) => w.whereNull('category').orWhereNot('category', 'bounce'));
    if (ids !== null) tq.whereIn('mailbox_id', ids.length ? ids : [-1]);
    const [t, n] = await Promise.all([
      tq.count({ n: '*' }).first(),
      db('notifications').where({ user_id: req.user.id }).whereNull('read_at').count({ n: '*' }).first(),
    ]);
    res.locals.nav = { inboxUnread: Number(t?.n || 0), notifications: Number(n?.n || 0) };
  } catch { /* non-fatal */ }
  next();
}

function requireAuth(req, res, next) {
  if (req.session?.pending2fa) return res.redirect('/2fa');
  if (!req.user) {
    if (req.get('HX-Request') === 'true') {
      res.set('HX-Redirect', '/login');
      return res.status(401).end();
    }
    return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) throw new HttpError(403, 'Admins only.');
  next();
}

/** Block viewers from state-changing requests. */
function requireWrite(req, res, next) {
  if (!canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  next();
}

/** Parse a positive integer route param or throw 404. */
function idParam(req, name = 'id') {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, 'Not found');
  return n;
}

module.exports = {
  HttpError, flash, back, validate, viewHelpers, loadUser, navCounts, requireAuth, requireAdmin, requireWrite, idParam,
  VIEWS: path.join(config.root, 'views'),
};
