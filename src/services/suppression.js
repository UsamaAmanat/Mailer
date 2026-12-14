'use strict';
/** Global suppression list (FR-UNS-*). */
const { db, now } = require('../db');
const { normalizeEmail, domainOf } = require('../lib/email');

/** Is the email (or its domain) suppressed? Returns the suppression row or null. */
async function isSuppressed(email) {
  const e = normalizeEmail(email);
  const d = domainOf(e);
  const row = await db('suppressions').whereIn('value', [e, d].filter(Boolean)).first();
  return row || null;
}

/** Bulk check -> Set of suppressed emails among the given list. */
async function suppressedSet(emails) {
  const list = [...new Set(emails.map(normalizeEmail))];
  const out = new Set();
  if (!list.length) return out;
  const domains = [...new Set(list.map(domainOf))];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const rows = await db('suppressions').whereIn('value', chunk).select('value');
    rows.forEach((r) => out.add(r.value));
  }
  const domRows = domains.length ? await db('suppressions').where({ type: 'domain' }).whereIn('value', domains).select('value') : [];
  const blocked = new Set(domRows.map((r) => r.value));
  if (blocked.size) list.forEach((e) => { if (blocked.has(domainOf(e))) out.add(e); });
  return out;
}

/**
 * Add an email or domain to the suppression list (idempotent).
 * value: "a@b.com" or "b.com" / "@b.com"
 */
async function addSuppression(value, reason = 'manual', { source = null, userId = null } = {}) {
  let v = String(value || '').trim().toLowerCase();
  if (!v) return false;
  let type = 'email';
  if (v.startsWith('@')) v = v.slice(1);
  if (!v.includes('@')) type = 'domain';
  else v = normalizeEmail(v);
  await db('suppressions').insert({ value: v, type, reason, source, created_by: userId, created_at: now() }).onConflict('value').ignore();
  if (type === 'email') {
    const status = reason === 'hard_bounce' ? 'bounced' : reason === 'unsubscribed' || reason === 'reply_request' ? 'unsubscribed' : 'suppressed';
    await db('leads').where({ email: v }).update({ global_status: status, updated_at: now() });
  }
  return true;
}

async function removeSuppression(value) {
  const v = String(value || '').trim().toLowerCase().replace(/^@/, '');
  const n = await db('suppressions').where({ value: v }).del();
  if (n && v.includes('@')) await db('leads').where({ email: v }).update({ global_status: 'active', updated_at: now() });
  return n > 0;
}

module.exports = { isSuppressed, suppressedSet, addSuppression, removeSuppression };
