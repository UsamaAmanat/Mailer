'use strict';
/**
 * DNS access for deliverability checks. Every check takes an injectable
 * `resolver` (same shape as createResolver()) so tests never hit the network.
 */
const dns = require('dns');
const config = require('../../config');

const NOT_FOUND = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME', 'NOTFOUND', 'ENOTIMP']);
const TRANSIENT = new Set(['ETIMEOUT', 'ETIMEDOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EREFUSED', 'ECANCELLED', 'EAI_AGAIN', 'ECONNRESET']);

/**
 * Create a resolver. Uses DNS_RESOLVER (config.dnsResolver) when set, otherwise the system resolver.
 * @param {{servers?: string[], timeout?: number}} [opts]
 */
function createResolver({ servers, timeout = 5000 } = {}) {
  const r = new dns.promises.Resolver({ timeout, tries: 2 });
  const list = servers || (config.dnsResolver ? config.dnsResolver.split(',').map((s) => s.trim()).filter(Boolean) : null);
  if (list && list.length) r.setServers(list);
  return {
    resolveMx: (d) => r.resolveMx(d),
    resolve4: (d) => r.resolve4(d),
    resolve6: (d) => r.resolve6(d),
    resolveTxt: (d) => r.resolveTxt(d),
    resolveCname: (d) => r.resolveCname(d),
    reverse: (ip) => r.reverse(ip),
  };
}

let shared = null;
/** Shared default resolver. */
function getResolver() {
  if (!shared) shared = createResolver();
  return shared;
}

const isNotFound = (err) => !!err && NOT_FOUND.has(err.code);
const isTransient = (err) => !!err && (TRANSIENT.has(err.code) || !NOT_FOUND.has(err.code));

/** TXT records joined into strings; [] when none. Throws on transient errors. */
async function txtRecords(resolver, name) {
  try {
    const rows = await resolver.resolveTxt(name);
    return rows.map((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks)));
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

/** A records; [] when none. */
async function aRecords(resolver, name) {
  try {
    return await resolver.resolve4(name);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

/** MX records sorted by priority; [] when none. */
async function mxRecords(resolver, name) {
  try {
    const mx = await resolver.resolveMx(name);
    return [...mx].sort((a, b) => a.priority - b.priority);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

/** Run a promise with a timeout (ms). */
function withTimeout(promise, ms, label = 'operation') {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => { const e = new Error(`${label} timed out`); e.code = 'ETIMEOUT'; reject(e); }, ms); }),
  ]);
}

module.exports = { createResolver, getResolver, isNotFound, isTransient, txtRecords, aRecords, mxRecords, withTimeout };
