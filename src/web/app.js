'use strict';
/**
 * Express application factory.
 *
 * Request pipeline:
 *   helmet -> static -> tracking-host guard -> public routes (tracking, hooks, cron tick)
 *   -> body parsers -> session -> csrf -> user/locals -> auth routes -> requireAuth -> module routers
 *
 * Module routers are mounted from MODULES; each file exports an express.Router.
 * CSRF tokens are read from header "x-csrf-token", body "_csrf" or query "_csrf"
 * (multipart forms must put it in the query string: action="/x?_csrf=<%= csrfToken %>").
 */
const path = require('path');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { csrfSync } = require('csrf-sync');
const config = require('../config');
const { db } = require('../db');
const log = require('../lib/logger')('web');
const KnexSessionStore = require('./sessionStore');
const mw = require('./middleware');
const { getSetting } = require('../services/settings');

const MODULES = [
  ['/', 'reports/dashboard'],
  ['/campaigns', 'campaigns/routes'],
  ['/templates', 'campaigns/templateRoutes'],
  ['/leads', 'leads/routes'],
  ['/imports', 'leads/importRoutes'],
  ['/suppressions', 'leads/suppressionRoutes'],
  ['/inbox', 'inbox/routes'],
  ['/mailboxes', 'mailboxes/routes'],
  ['/deliverability', 'deliverability/routes'],
  ['/reports', 'reports/routes'],
  ['/settings', 'settings/routes'],
  ['/notifications', 'settings/notificationRoutes'],
];

function loadModuleRouter(rel) {
  const file = path.join(__dirname, '..', 'modules', rel);
  try {
    return require(file);
  } catch (err) {
    // Only fall back when the router file itself is missing; a missing nested
    // dependency is a real bug and must surface.
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(`'${file}'`)) {
      log.warn({ module: rel }, 'module router not found; mounting placeholder');
      const r = express.Router();
      r.get('/', (req, res) => res.page('placeholder', { title: 'Coming soon', moduleName: rel }));
      return r;
    }
    throw err;
  }
}

let trackingHostCache = { at: 0, hosts: new Set() };
async function trackingHosts() {
  if (Date.now() - trackingHostCache.at < 60000) return trackingHostCache.hosts;
  try {
    const rows = await db('domains').whereNotNull('tracking_host').pluck('tracking_host');
    trackingHostCache = { at: Date.now(), hosts: new Set(rows.map((r) => String(r).toLowerCase())) };
  } catch { /* table may not exist yet */ }
  return trackingHostCache.hosts;
}

const REQUEST_TIMEOUT_MS = 60000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
/** Paths every hostname may serve: open pixel, click, unsubscribe, verification, health. */
const PUBLIC_PATH_RE = /^\/(o|c|u)\/|^\/\.well-known\/|^\/healthz$/;

/**
 * Decide whether a request hostname gets the full app ('app') or only the
 * public tracking routes ('tracking').
 *  - production: only the APP_URL host is 'app'
 *  - development: the APP_URL host, localhost and any host that is not a
 *    registered tracking domain are 'app'
 */
function hostRole(host, { appHostname, isProd, trackingHosts = null }) {
  const h = String(host || '').toLowerCase();
  if (!h || h === appHostname) return 'app';
  if (isProd) return 'tracking';
  if (LOCAL_HOSTS.has(h)) return 'app';
  return trackingHosts && trackingHosts.has(h) ? 'tracking' : 'app';
}

function createApp() {
  const app = express();
  app.set('views', config.dirs.views);
  app.set('view engine', 'ejs');
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  if (config.isProd) app.enable('view cache');

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameSrc: ["'self'"],
        frameAncestors: ["'self'"],
        formAction: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: config.isProd ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: config.isProd ? { maxAge: 15552000, includeSubDomains: false } : false,
  }));

  // ---- keep search engines out: Mailer is a private tool, and tracking hosts
  // only serve pixels/redirects. The header covers every page on every host;
  // robots.txt lets crawlers see that header on pages (so they drop them) but
  // keeps them off tracking/unsubscribe links entirely.
  app.use((req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    next();
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /o/\nDisallow: /c/\nDisallow: /u/\nDisallow: /internal/\n');
  });

  // ---- static assets
  const staticOpts = { maxAge: config.isProd ? '7d' : 0, index: false };
  app.use('/public', express.static(config.dirs.public, staticOpts));
  const nm = path.join(config.root, 'node_modules');
  app.get('/vendor/htmx.min.js', (req, res) => res.sendFile(path.join(nm, 'htmx.org/dist/htmx.min.js'), staticOpts));
  app.get('/vendor/chart.umd.min.js', (req, res) => res.sendFile(path.join(nm, 'chart.js/dist/chart.umd.min.js'), staticOpts));
  app.get('/favicon.ico', (req, res) => res.sendFile(path.join(config.dirs.public, 'img', 'favicon.svg'), { ...staticOpts, headers: { 'Content-Type': 'image/svg+xml' } }));

  // ---- request time limit: never leave the browser loading forever. A request
  // that has not answered in REQUEST_TIMEOUT_MS gets a 503 and is logged, so a
  // stuck dependency shows up in logs/app.log instead of as a spinning tab.
  app.use((req, res, next) => {
    const timer = setTimeout(() => {
      if (res.headersSent) return;
      log.warn({ method: req.method, url: req.originalUrl }, 'request timed out');
      res.status(503).type('text').send('The server took too long to respond. Please reload the page.');
    }, REQUEST_TIMEOUT_MS);
    const clear = () => clearTimeout(timer);
    res.on('finish', clear);
    res.on('close', clear);
    next();
  });

  // ---- host guard (FR-TD-2): the app UI is only served on the APP_URL host.
  // Any other hostname pointed at this app (tracking domains, whether or not
  // they are registered in Mailer yet) only serves tracking, unsubscribe,
  // verification and health routes; everything else goes to the homepage.
  // In development, localhost addresses are treated as the app host.
  const appHostname = config.appHost.split(':')[0];
  app.use(async (req, res, next) => {
    const host = (req.hostname || '').toLowerCase();
    const registered = config.isProd ? null : await trackingHosts();
    if (hostRole(host, { appHostname, isProd: config.isProd, trackingHosts: registered }) === 'app') return next();
    if (PUBLIC_PATH_RE.test(req.path)) return next();
    const general = await getSetting('general');
    if (general.homepage_url) return res.redirect(302, general.homepage_url);
    return res.status(404).send('Not found');
  });

  // ---- public routes (no session/csrf)
  // Health check used by deploys and bin/watchdog.sh: also proves the database answers.
  app.get('/healthz', async (req, res) => {
    try {
      await withTimeout(db.raw('select 1'), 5000);
      res.json({ ok: true, db: 'ok' });
    } catch (err) {
      log.error({ err }, 'health check: database not responding');
      res.status(503).json({ ok: false, db: 'down' });
    }
  });
  app.use('/', loadPublicRouter());
  app.post('/internal/tick/:worker', express.json(), async (req, res) => {
    const key = req.get('x-cron-secret') || req.query.key;
    const { safeEqual } = require('../lib/crypto');
    if (!key || !safeEqual(key, config.secrets.cron)) return res.status(403).json({ ok: false });
    const { runWorker } = require('../workers');
    const result = await runWorker(req.params.worker);
    res.json(result);
  });

  // ---- body parsing, session, csrf
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use(session({
    name: 'mailer.sid',
    secret: config.secrets.session,
    store: new KnexSessionStore(),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: config.isProd && config.appUrl.startsWith('https'), maxAge: 7 * 86400000 },
  }));

  app.use(mw.viewHelpers(app));

  const { csrfSynchronisedProtection, generateToken } = csrfSync({
    getTokenFromRequest: (req) => req.get('x-csrf-token') || (req.body && req.body._csrf) || (req.query && req.query._csrf),
  });
  app.use((req, res, next) => {
    res.locals.csrfToken = generateToken(req);
    next();
  });
  app.use(csrfSynchronisedProtection);

  app.use(mw.loadUser);

  // ---- auth routes (login, setup, 2fa, invite, reset, account)
  const authRoutes = require('../modules/auth/routes');
  app.use(mw.navCounts);
  app.use('/', authRoutes);

  // ---- everything below requires login
  app.use(mw.requireAuth);
  app.use(authRoutes.enforce2fa);
  // Viewers are read-only (FR-AUTH-8): block state-changing requests except personal ones.
  app.use((req, res, next) => {
    if (req.user.role !== 'viewer' || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (/^\/(logout|account|notifications)/.test(req.path)) return next();
    throw new mw.HttpError(403, 'Your role is read-only.');
  });

  for (const [mount, rel] of MODULES) app.use(mount, loadModuleRouter(rel));

  // ---- 404 & errors
  app.use((req, res) => {
    res.status(404);
    return res.page('error', { title: 'Not found', status: 404, message: 'The page you are looking for does not exist.', layout: req.user ? 'layout' : 'auth-layout' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use(async (err, req, res, next) => {
    let status = err.status || err.statusCode || 500;
    let message = err.expose || (status < 500 && err.message) ? err.message : 'Something went wrong. The error has been logged.';
    if (err.code === 'EBADCSRFTOKEN' || /csrf/i.test(err.message || '')) {
      status = 403;
      message = 'Your session form token expired. Please reload the page and try again.';
    }
    if (err.code === 'LIMIT_FILE_SIZE') {
      status = 413;
      message = `File too large (max ${Math.round(config.maxUploadBytes / 1048576)} MB).`;
    }
    if (status >= 500) log.error({ err, url: req.originalUrl }, 'request failed');
    if (res.headersSent) return;
    res.status(status);
    if (req.get('HX-Request') === 'true' || req.accepts(['html', 'json']) === 'json') {
      return res.type('text').send(message);
    }
    try {
      return await res.page('error', { title: 'Error', status, message, layout: req.user ? 'layout' : 'auth-layout' });
    } catch (e) {
      return res.type('text').send(message);
    }
  });

  return app;
}

function loadPublicRouter() {
  try {
    return require('../modules/tracking/public');
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') throw err;
    return express.Router();
  }
}

module.exports = { createApp, hostRole, PUBLIC_PATH_RE };
