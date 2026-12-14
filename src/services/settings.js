'use strict';
/**
 * Global key/value settings (FR-SET-1) with a short in-process cache.
 * Known keys:
 *   general          { company_name, company_address, homepage_url, default_timezone }
 *   sending          { paused: bool, global_hourly_cap, global_daily_cap, imap_stale_hours }
 *   category_rules   see modules/inbox/rules.js (DEFAULT_CATEGORY_RULES)
 *   retention        { events_days, inbound_days, logs_days }
 *   meeting_webhook_secret  string
 *   security         { require_2fa: bool }
 */
const { db, now, j, js } = require('../db');
const config = require('../config');

const TTL = 15000;
const cache = new Map();

const DEFAULTS = {
  general: { company_name: 'My Company', company_address: '', homepage_url: '', default_timezone: config.defaultTimezone },
  sending: { paused: false, global_hourly_cap: config.caps.globalHourly, global_daily_cap: config.caps.globalDaily, imap_stale_hours: 2 },
  retention: { events_days: 365, inbound_days: 730, logs_days: 14 },
  security: { require_2fa: false },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/**
 * Read a setting. The cache holds only the stored value; the caller's default
 * is applied on every call (different callers may pass different defaults).
 */
async function getSetting(key, def) {
  let hit = cache.get(key);
  if (!hit || hit.exp <= Date.now()) {
    const row = await db('settings').where({ key }).first();
    hit = { stored: row ? j(row.value, null) : null, exp: Date.now() + TTL };
    cache.set(key, hit);
  }
  const fallback = def !== undefined ? def : DEFAULTS[key];
  const stored = hit.stored;
  if (stored === null || stored === undefined) return isObj(fallback) ? structuredClone(fallback) : fallback ?? null;
  if (isObj(stored) && isObj(fallback)) return { ...structuredClone(fallback), ...structuredClone(stored) };
  return isObj(stored) ? structuredClone(stored) : stored;
}

async function setSetting(key, value) {
  const row = { key, value: js(value), updated_at: now() };
  await db('settings').insert(row).onConflict('key').merge(['value', 'updated_at']);
  cache.delete(key);
  return value;
}

function clearSettingsCache() {
  cache.clear();
}

module.exports = { getSetting, setSetting, clearSettingsCache, SETTINGS_DEFAULTS: DEFAULTS };
