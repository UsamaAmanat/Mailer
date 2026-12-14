'use strict';
/**
 * DNSBL monitoring (FR-BL-*). IP lists are queried as <reversed-ip>.<zone>, domain lists as
 * <domain>.<zone>. A 127.0.0.x answer means "listed", except well-known "query refused"
 * codes (Spamhaus 127.255.255.x, URIBL/SURBL 127.0.0.1) which are reported as errors.
 */
const net = require('net');
const { db, now, j, js } = require('../../db');
const { getSetting } = require('../../services/settings');
const { notify } = require('../../services/notify');
const log = require('../../lib/logger')('worker:blacklist');
const { getResolver, isNotFound, withTimeout } = require('./dns');
const { discoverSendingIp } = require('./domains');

/** Bundled default list set. `major` listings auto-pause mailboxes. */
const DEFAULT_LISTS = [
  { key: 'spamhaus_zen', name: 'Spamhaus ZEN', zone: 'zen.spamhaus.org', type: 'ip', major: true, delist: 'https://check.spamhaus.org/' },
  { key: 'barracuda', name: 'Barracuda', zone: 'b.barracudacentral.org', type: 'ip', major: true, delist: 'https://www.barracudacentral.org/rbl/removal-request' },
  { key: 'spamcop', name: 'SpamCop', zone: 'bl.spamcop.net', type: 'ip', major: true, delist: 'https://www.spamcop.net/bl.shtml' },
  { key: 'mailspike', name: 'Mailspike', zone: 'bl.mailspike.net', type: 'ip', major: false, delist: 'https://mailspike.org/iplookup.html' },
  { key: 'psbl', name: 'PSBL', zone: 'psbl.surriel.com', type: 'ip', major: false, delist: 'https://psbl.org/' },
  { key: 'uceprotect1', name: 'UCEPROTECT L1', zone: 'dnsbl-1.uceprotect.net', type: 'ip', major: false, delist: 'https://www.uceprotect.net/en/rblcheck.php' },
  { key: 'spamhaus_dbl', name: 'Spamhaus DBL', zone: 'dbl.spamhaus.org', type: 'domain', major: true, delist: 'https://check.spamhaus.org/' },
  { key: 'surbl', name: 'SURBL', zone: 'multi.surbl.org', type: 'domain', major: false, delist: 'https://surbl.org/surbl-analysis' },
  { key: 'uribl', name: 'URIBL', zone: 'multi.uribl.com', type: 'domain', major: false, delist: 'https://admin.uribl.com/' },
];

/** Configured list set (settings key `blacklist_lists`), defaults to the bundled list. */
async function getLists() {
  const lists = await getSetting('blacklist_lists', null);
  if (!Array.isArray(lists) || !lists.length) return DEFAULT_LISTS.map((l) => ({ ...l, enabled: true }));
  return lists.map((l) => ({ enabled: true, ...l }));
}

/** Build the DNS query name for a target on a list. */
function queryName(target, list) {
  if (list.type === 'ip') {
    if (!net.isIPv4(target)) return null;
    return `${target.split('.').reverse().join('.')}.${list.zone}`;
  }
  return `${String(target).toLowerCase().replace(/\.$/, '')}.${list.zone}`;
}

/**
 * Interpret DNSBL A-record answers.
 * @returns {{listed:boolean, error:string|null, response:string|null}}
 */
function interpretResponse(list, addresses) {
  const addrs = (addresses || []).filter(Boolean);
  if (!addrs.length) return { listed: false, error: null, response: null };
  const response = addrs.join(',');
  if (addrs.some((a) => /^127\.255\.255\.\d+$/.test(a))) {
    return { listed: false, error: 'Query refused (public resolver or rate limit). Use your own DNS resolver or a free Spamhaus DQS key.', response };
  }
  if (list.type === 'domain' && /(surbl|uribl)/.test(list.zone) && addrs.every((a) => a === '127.0.0.1')) {
    return { listed: false, error: 'Query refused by list (public resolver blocked).', response };
  }
  const listed = addrs.some((a) => /^127\.\d+\.\d+\.\d+$/.test(a));
  return { listed, error: listed ? null : `Unexpected response ${response}`, response };
}

/** Check one target against one list. */
async function checkOne(target, list, resolver) {
  const name = queryName(target, list);
  if (!name) return { listed: false, error: 'invalid target', response: null };
  try {
    const addrs = await withTimeout(resolver.resolve4(name), 8000, 'dnsbl');
    return interpretResponse(list, addrs);
  } catch (err) {
    if (isNotFound(err)) return { listed: false, error: null, response: null };
    return { listed: false, error: `DNS error ${err.code || err.message}`, response: null };
  }
}

/** Check a set of targets ({target, type}) against all enabled lists of matching type. */
async function checkTargets(targets, { lists, resolver = getResolver() } = {}) {
  const enabled = (lists || await getLists()).filter((l) => l.enabled !== false);
  const jobs = [];
  for (const t of targets) {
    for (const l of enabled.filter((x) => x.type === t.type)) {
      jobs.push(checkOne(t.target, l, resolver).then((r) => ({
        target: t.target, target_type: t.type, list: l.key, name: l.name, zone: l.zone, major: !!l.major, delist: l.delist || null, ...r,
      })));
    }
  }
  return Promise.all(jobs);
}

/**
 * Job: blacklist checks for one domain (or all domains with mailboxes).
 * Stores per-list rows in blacklist_checks and a summary in domains.blacklist_json; notifies on new listings.
 */
async function runBlacklistJob({ domainId } = {}, { resolver } = {}) {
  const q = db('domains');
  if (domainId) q.where({ id: domainId });
  else q.whereExists(db('mailboxes').whereRaw('mailboxes.domain_id = domains.id').select(db.raw('1')));
  const domains = await q;
  const lists = await getLists();
  let items = 0;
  for (const d of domains) {
    const { ip } = await discoverSendingIp(d, { resolver: resolver || getResolver() });
    const targets = [{ target: d.name, type: 'domain' }];
    if (d.tracking_host) targets.push({ target: d.tracking_host, type: 'domain' });
    if (ip) targets.push({ target: ip, type: 'ip' });
    const results = await checkTargets(targets, { lists, resolver: resolver || getResolver() });
    const t = now();
    const prev = j(d.blacklist_json, null);
    const prevListed = new Set((prev?.results || []).filter((r) => r.listed).map((r) => `${r.target}|${r.list}`));
    if (results.length) {
      await db('blacklist_checks').insert(results.map((r) => ({
        target: r.target, target_type: r.target_type, list: r.list, listed: r.listed ? 1 : 0,
        response: (r.error || r.response || '').slice(0, 191) || null, checked_at: t,
      })));
    }
    await db('domains').where({ id: d.id }).update({ blacklist_json: js({ checked_at: t, ip, results }), last_blacklist_check_at: t, updated_at: t });
    const fresh = results.filter((r) => r.listed && !prevListed.has(`${r.target}|${r.list}`));
    if (fresh.length) {
      await notify({
        admins: true, type: 'blacklist',
        title: `${d.name}: new blacklist listing`,
        body: fresh.map((r) => `${r.target} on ${r.name}`).join('; '),
        link: `/deliverability/blacklists`,
      });
      log.warn({ domain: d.name, listings: fresh.map((r) => r.list) }, 'new blacklist listing');
    }
    items += results.length;
  }
  return items;
}

module.exports = { DEFAULT_LISTS, getLists, queryName, interpretResponse, checkOne, checkTargets, runBlacklistJob };
