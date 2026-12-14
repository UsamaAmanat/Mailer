'use strict';
/**
 * Signed tokens for public tracking/unsubscribe URLs (NFR-S-5).
 * Format: <payload>.<sig12>  where payload is [A-Za-z0-9-] only.
 *   open:        o<msgRef>
 *   click:       c<msgRef>-<linkIdx>
 *   unsubscribe: u<leadId>-<msgRef|x>
 */
const { hmac, safeEqual } = require('./crypto');

const SIG_LEN = 12;

function sign(payload) {
  return `${payload}.${hmac(payload, 'token').slice(0, SIG_LEN)}`;
}

function verify(token) {
  if (typeof token !== 'string') return null;
  const clean = token.replace(/\.gif$/i, '');
  const dot = clean.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = clean.slice(0, dot);
  const sig = clean.slice(dot + 1);
  if (!/^[A-Za-z0-9-]+$/.test(payload)) return null;
  const expected = hmac(payload, 'token').slice(0, SIG_LEN);
  return safeEqual(sig, expected) ? payload : null;
}

const openToken = (msgRef) => sign(`o${msgRef}`);
const clickToken = (msgRef, idx) => sign(`c${msgRef}-${idx}`);
const unsubToken = (leadId, msgRef) => sign(`u${leadId}-${msgRef || 'x'}`);

/** Parse a verified token into { type, msgRef, idx, leadId } or null. */
function parse(token) {
  const p = verify(token);
  if (!p) return null;
  const kind = p[0];
  const rest = p.slice(1);
  if (kind === 'o') return { type: 'open', msgRef: rest };
  if (kind === 'c') {
    const [msgRef, idx] = rest.split('-');
    return { type: 'click', msgRef, idx: parseInt(idx, 10) };
  }
  if (kind === 'u') {
    const [leadId, msgRef] = rest.split('-');
    return { type: 'unsubscribe', leadId: parseInt(leadId, 10), msgRef: msgRef === 'x' ? null : msgRef };
  }
  return null;
}

module.exports = { sign, verify, openToken, clickToken, unsubToken, parse };
