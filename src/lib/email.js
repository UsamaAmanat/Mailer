'use strict';
/** Email-address helpers. */
const { FREE_MAIL_DOMAINS, ROLE_LOCAL_PARTS } = require('./constants');

// Practical RFC 5322 subset: local@domain.tld, no spaces, sane characters.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

function normalizeEmail(s) {
  return String(s ?? '').trim().replace(/^mailto:/i, '').replace(/^<|>$/g, '').toLowerCase();
}

function isValidEmail(s) {
  const e = normalizeEmail(s);
  if (e.length > 191 || !EMAIL_RE.test(e)) return false;
  const [local] = e.split('@');
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return true;
}

function domainOf(email) {
  const e = normalizeEmail(email);
  const at = e.lastIndexOf('@');
  return at >= 0 ? e.slice(at + 1) : '';
}

function localPart(email) {
  const e = normalizeEmail(email);
  const at = e.lastIndexOf('@');
  return at >= 0 ? e.slice(0, at) : e;
}

const isFreeMail = (email) => FREE_MAIL_DOMAINS.has(domainOf(email));
const isRoleAddress = (email) => ROLE_LOCAL_PARTS.has(localPart(email).split('+')[0]);

/** Extract email addresses from free text. */
function findEmails(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    out.add(m[0].toLowerCase());
  }
  return [...out];
}

/** Strip Re:/Fwd:/AW:/SV: etc. prefixes for subject matching. */
function baseSubject(s) {
  let out = String(s ?? '').trim();
  const re = /^(re|fw|fwd|aw|sv|vs|wg|tr|rif|r|antw|ref|odp|vb)\s*(\[\d+\])?\s*:\s*/i;
  let guard = 0;
  while (re.test(out) && guard++ < 10) out = out.replace(re, '');
  return out.trim().toLowerCase();
}

/** Parse a "Name <email>" style string into { name, email }. */
function parseAddress(s) {
  const str = String(s ?? '').trim();
  const m = /^(.*)<([^>]+)>\s*$/.exec(str);
  if (m) return { name: m[1].trim().replace(/^"|"$/g, ''), email: normalizeEmail(m[2]) };
  return { name: '', email: normalizeEmail(str) };
}

module.exports = { EMAIL_RE, normalizeEmail, isValidEmail, domainOf, localPart, isFreeMail, isRoleAddress, findEmails, baseSubject, parseAddress };
