'use strict';
/**
 * Central configuration. Reads .env (if present) and environment variables.
 * In development, missing secrets are generated once and persisted to
 * data/.secrets.json so the app works out of the box. In production, missing
 * secrets are a hard error.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

/*
 * Environment sources, first match wins per variable (dotenv never overrides):
 *   1. real environment (e.g. DirectAdmin "Setup Node.js App" variables)
 *   2. MAILER_ENV_FILE, or ~/.mailer.env  (production: lives OUTSIDE the app
 *      folder, so `rsync --delete` deploys never remove it, and cron workers,
 *      which do not receive the panel's variables, read the same values)
 *   3. <app>/.env  (local development)
 */
const homeEnv = process.env.MAILER_ENV_FILE || path.join(os.homedir(), '.mailer.env');
if (process.env.NODE_ENV !== 'test') {
  for (const file of [homeEnv, path.join(ROOT, '.env')]) {
    if (fs.existsSync(file)) require('dotenv').config({ path: file, quiet: true });
  }
}

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';
const isTest = env === 'test';

function int(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

/** Resolve a folder setting: "~/x" -> home dir, relative -> app root, absolute as-is. */
function resolveDir(p, def) {
  let v = String(p || def).trim();
  if (v === '~' || v.startsWith('~/')) v = path.join(os.homedir(), v.slice(1));
  return path.isAbsolute(v) ? v : path.join(ROOT, v);
}

const dataDir = path.join(ROOT, 'data');

function loadSecrets() {
  const names = ['APP_ENC_KEY', 'SESSION_SECRET', 'TRACKING_SECRET', 'CRON_SECRET'];
  const out = {};
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length && isProd) {
    throw new Error(`Missing required secrets in production: ${missing.join(', ')}`);
  }
  let persisted = {};
  const file = path.join(dataDir, '.secrets.json');
  if (missing.length && !isTest) {
    try { persisted = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { persisted = {}; }
  }
  let changed = false;
  for (const n of names) {
    if (process.env[n]) { out[n] = process.env[n]; continue; }
    if (isTest) { out[n] = crypto.createHash('sha256').update('test-' + n).digest('base64'); continue; }
    if (!persisted[n]) { persisted[n] = crypto.randomBytes(32).toString('base64'); changed = true; }
    out[n] = persisted[n];
  }
  if (changed) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(persisted, null, 2), { mode: 0o600 });
  }
  return out;
}

const secrets = loadSecrets();

function dbConfig() {
  const client = process.env.DB_CLIENT || (isProd ? 'mysql2' : 'better-sqlite3');
  if (client === 'better-sqlite3' || client === 'sqlite3') {
    const filename = isTest
      ? ':memory:'
      : resolveDir(process.env.DB_FILE, './data/dev.sqlite3');
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
    return {
      client: 'better-sqlite3',
      connection: { filename },
      useNullAsDefault: true,
      pool: {
        min: 1,
        max: 1,
        afterCreate(conn, done) {
          conn.pragma('journal_mode = WAL');
          conn.pragma('foreign_keys = ON');
          conn.pragma('busy_timeout = 5000');
          done();
        },
      },
      migrations: { directory: path.join(ROOT, 'migrations') },
    };
  }
  return {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST || 'localhost',
      port: int('DB_PORT', 3306),
      user: process.env.DB_USER,
      password: process.env.DB_PASS ?? process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      charset: 'utf8mb4',
      timezone: 'Z',
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: false,
      // Fail fast instead of hanging on a dead/stale MySQL socket (an idle
      // shared-hosting process can come back to half-closed connections).
      connectTimeout: 10000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
    },
    pool: { min: 0, max: int('DB_POOL_MAX', 5), idleTimeoutMillis: 30000 },
    acquireConnectionTimeout: 10000,
    migrations: { directory: path.join(ROOT, 'migrations') },
  };
}

const appUrl = (process.env.APP_URL || `http://localhost:${int('PORT', 3000)}`).replace(/\/+$/, '');

const config = {
  root: ROOT,
  env,
  isProd,
  isTest,
  port: int('PORT', 3000),
  appUrl,
  appHost: new URL(appUrl).host.toLowerCase(),
  db: dbConfig(),
  secrets: {
    encKey: secrets.APP_ENC_KEY,
    session: secrets.SESSION_SECRET,
    tracking: secrets.TRACKING_SECRET,
    cron: secrets.CRON_SECRET,
  },
  budgets: {
    send: int('SEND_TICK_BUDGET_S', 50) * 1000,
    inbox: int('INBOX_TICK_BUDGET_S', 100) * 1000,
    maintain: int('MAINTAIN_TICK_BUDGET_S', 120) * 1000,
    health: int('HEALTH_TICK_BUDGET_S', 300) * 1000,
  },
  caps: {
    globalHourly: int('GLOBAL_HOURLY_CAP', 200),
    globalDaily: int('GLOBAL_DAILY_CAP', 1500),
  },
  defaultTimezone: process.env.DEFAULT_TIMEZONE || 'UTC',
  dirs: {
    data: dataDir,
    logs: resolveDir(process.env.LOG_DIR, './logs'),
    uploads: resolveDir(process.env.UPLOAD_DIR, './uploads'),
    backups: resolveDir(process.env.BACKUP_DIR, './backups'),
    views: path.join(ROOT, 'views'),
    public: path.join(ROOT, 'public'),
  },
  dnsResolver: process.env.DNS_RESOLVER || '',
  logLevel: process.env.LOG_LEVEL || (isProd ? 'info' : isTest ? 'silent' : 'debug'),
  maxUploadBytes: int('MAX_UPLOAD_MB', 20) * 1024 * 1024,
};

module.exports = config;
