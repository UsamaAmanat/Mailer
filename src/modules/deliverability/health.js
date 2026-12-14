'use strict';
/**
 * Deliverability health (FR-HC-*): DNS authentication checks (SPF/DKIM/DMARC/MX/PTR/tracking),
 * 0-100 health scores with factor breakdown, guard rules (FR-HC-4, FR-ROT-6) and the daily
 * health worker step.
 */
const net = require('net');
const { db, now, j, js, insertId } = require('../../db');
const log = require('../../lib/logger')('worker:health');
const { notify } = require('../../services/notify');
const { audit } = require('../../services/audit');
const { getResolver, createResolver, txtRecords, aRecords, mxRecords, isNotFound } = require('./dns');
const { discoverSendingIp, domainMailboxIds } = require('./domains');

const DAY = 86400000;
const WARMING_DAYS_DEFAULT = 14;

// ===================================================================== SPF
/** Parse an SPF record into mechanisms/modifiers. */
function parseSpf(record) {
  const terms = String(record || '').trim().split(/\s+/).slice(1);
  const mechanisms = [];
  const modifiers = {};
  for (const term of terms) {
    const mod = /^([a-z][a-z0-9_.-]*)=(.*)$/i.exec(term);
    if (mod) { modifiers[mod[1].toLowerCase()] = mod[2]; continue; }
    const m = /^([+\-~?]?)([a-z0-9]+)(?::([^/]*))?(?:\/(\d+))?(?:\/\/(\d+))?$/i.exec(term);
    if (!m) { mechanisms.push({ qualifier: '+', type: 'invalid', value: term }); continue; }
    mechanisms.push({ qualifier: m[1] || '+', type: m[2].toLowerCase(), value: m[3] || null, cidr: m[4] ? Number(m[4]) : null });
  }
  const allMech = mechanisms.find((x) => x.type === 'all');
  return { mechanisms, modifiers, all: allMech ? allMech.qualifier : null };
}

function ipToInt(ip) {
  return ip.split('.').reduce((acc, o) => ((acc << 8) + Number(o)) >>> 0, 0);
}

/** Does an IPv4 address fall inside network/cidr? */
function ipInCidr(ip, network, cidr = 32) {
  if (!net.isIPv4(ip) || !net.isIPv4(network)) return false;
  const bits = Math.max(0, Math.min(32, Number.isFinite(cidr) ? cidr : 32));
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(network) & mask);
}

const QUAL_RESULT = { '+': 'pass', '-': 'fail', '~': 'softfail', '?': 'neutral' };

/**
 * Evaluate SPF for (domain, ip). Returns { result, lookups, record }.
 * result: pass | fail | softfail | neutral | none | permerror | temperror
 */
async function evaluateSpf(domain, ip, resolver, ctx = { lookups: 0, depth: 0 }) {
  let records;
  try {
    records = (await txtRecords(resolver, domain)).filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  } catch {
    return { result: 'temperror', lookups: ctx.lookups, record: null };
  }
  if (!records.length) return { result: 'none', lookups: ctx.lookups, record: null };
  if (records.length > 1) return { result: 'permerror', lookups: ctx.lookups, record: records.join(' | '), error: 'multiple_records' };
  const record = records[0];
  const spf = parseSpf(record);
  const bump = () => { ctx.lookups++; return ctx.lookups > 10; };
  if (ctx.depth > 10) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_deep' };

  for (const m of spf.mechanisms) {
    let match = false;
    try {
      switch (m.type) {
        case 'ip4': match = !!ip && ipInCidr(ip, m.value, m.cidr ?? 32); break;
        case 'ip6': match = false; break;
        case 'all': match = true; break;
        case 'a': {
          if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
          const a = await aRecords(resolver, m.value || domain);
          match = !!ip && a.some((x) => ipInCidr(ip, x, m.cidr ?? 32));
          break;
        }
        case 'mx': {
          if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
          const mx = await mxRecords(resolver, m.value || domain);
          for (const r of mx.slice(0, 10)) {
            const a = await aRecords(resolver, r.exchange);
            if (ip && a.some((x) => ipInCidr(ip, x, m.cidr ?? 32))) { match = true; break; }
          }
          break;
        }
        case 'include': {
          if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
          const r = await evaluateSpf(m.value, ip, resolver, { lookups: ctx.lookups, depth: ctx.depth + 1 });
          ctx.lookups = r.lookups;
          if (r.result === 'permerror' || r.result === 'none') return { result: 'permerror', lookups: ctx.lookups, record, error: `include_${m.value}_${r.result}` };
          if (r.result === 'temperror') return { result: 'temperror', lookups: ctx.lookups, record };
          match = r.result === 'pass';
          break;
        }
        case 'exists': {
          if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
          if (m.value && !m.value.includes('%')) match = (await aRecords(resolver, m.value)).length > 0;
          break;
        }
        case 'ptr':
          if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
          break;
        default:
          return { result: 'permerror', lookups: ctx.lookups, record, error: `unknown_mechanism_${m.type}` };
      }
    } catch (err) {
      if (!isNotFound(err)) return { result: 'temperror', lookups: ctx.lookups, record };
    }
    if (match) return { result: QUAL_RESULT[m.qualifier] || 'pass', lookups: ctx.lookups, record, matched: `${m.type}${m.value ? ':' + m.value : ''}` };
  }
  if (spf.modifiers.redirect) {
    if (bump()) return { result: 'permerror', lookups: ctx.lookups, record, error: 'too_many_lookups' };
    const r = await evaluateSpf(spf.modifiers.redirect, ip, resolver, { lookups: ctx.lookups, depth: ctx.depth + 1 });
    return { ...r, record };
  }
  return { result: 'neutral', lookups: ctx.lookups, record };
}

/** Suggested SPF record that authorizes ip (merging into an existing record when present). */
function suggestSpf(existing, ip) {
  if (!existing) return `v=spf1 a mx${ip ? ` ip4:${ip}` : ''} ~all`;
  if (!ip || existing.includes(`ip4:${ip}`)) return existing;
  const parts = existing.trim().split(/\s+/);
  const allIdx = parts.findIndex((p) => /^[+\-~?]?all$/i.test(p) || /^redirect=/i.test(p));
  if (allIdx === -1) return `${existing.trim()} ip4:${ip} ~all`;
  parts.splice(allIdx, 0, `ip4:${ip}`);
  return parts.join(' ');
}

async function checkSpf(domain, ip, resolver) {
  const r = await evaluateSpf(domain, ip, resolver);
  const base = { record: r.record, details: { result: r.result, lookups: r.lookups, error: r.error || null } };
  if (r.result === 'none') {
    return { ...base, status: 'fail', message: 'No SPF record found. Receivers cannot verify that your server may send for this domain.', fix: suggestSpf(null, ip) };
  }
  if (r.result === 'temperror') return { ...base, status: 'error', message: 'DNS lookup failed while evaluating SPF. Try again later.' };
  if (r.result === 'permerror') {
    const why = r.error === 'multiple_records' ? 'There are multiple SPF records — merge them into one.'
      : r.error === 'too_many_lookups' ? 'SPF needs more than 10 DNS lookups (RFC 7208 limit) — flatten includes.'
        : `SPF record is invalid (${r.error || 'permerror'}).`;
    return { ...base, status: 'fail', message: why, fix: r.error === 'multiple_records' ? suggestSpf(null, ip) : null };
  }
  const allQ = parseSpf(r.record).all;
  if (!ip) {
    return { ...base, status: 'warn', message: 'SPF record found, but the sending IP is unknown so it could not be verified. Set the sending IP on this domain.' };
  }
  if (r.result === 'pass') {
    if (allQ === '+') return { ...base, status: 'warn', message: 'SPF passes but ends with "+all", which allows anyone to send as your domain. Use "~all" or "-all".', fix: r.record.replace(/\+all/i, '~all') };
    return { ...base, status: 'pass', message: `SPF authorizes ${ip}${r.matched ? ` (via ${r.matched})` : ''}.` };
  }
  return { ...base, status: 'fail', message: `SPF does not authorize your sending IP ${ip} (result: ${r.result}).`, fix: suggestSpf(r.record, ip) };
}

// ===================================================================== DKIM
/** Parse "k=v; k2=v2" tag lists (DKIM/DMARC). */
function parseTags(record) {
  const out = {};
  for (const part of String(record || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

function dkimKeyBits(p) {
  const len = Buffer.from(String(p).replace(/\s+/g, ''), 'base64').length;
  if (!len) return 0;
  if (len <= 100) return 512;
  if (len <= 170) return 1024;
  if (len <= 300) return 2048;
  return 4096;
}

async function checkDkim(domain, selector, resolver) {
  const name = `${selector || 'x'}._domainkey.${domain}`;
  let recs;
  try {
    recs = await txtRecords(resolver, name);
  } catch {
    return { status: 'error', record: null, message: `DNS lookup failed for ${name}.` };
  }
  const rec = recs.find((r) => /(^|;)\s*p=/i.test(r));
  if (!rec) {
    return {
      status: 'fail', record: null, name,
      message: `No DKIM key found at ${name}. In DirectAdmin open E-mail Manager → DKIM and enable it for the domain, then publish the TXT record if your DNS is external. If you use a different selector, change it below.`,
    };
  }
  const tags = parseTags(rec);
  if (!tags.p) return { status: 'fail', record: rec, name, message: 'DKIM key is revoked (empty p= tag).' };
  const bits = dkimKeyBits(tags.p);
  if (bits && bits < 1024) return { status: 'warn', record: rec, name, details: { bits }, message: `DKIM key is only ~${bits} bits. Use at least 1024 (2048 recommended).` };
  return { status: 'pass', record: rec, name, details: { bits, k: tags.k || 'rsa' }, message: `DKIM key published (${tags.k || 'rsa'}, ~${bits} bits).` };
}

// ===================================================================== DMARC
function suggestDmarc(domain) {
  return `v=DMARC1; p=none; rua=mailto:dmarc@${domain}; adkim=r; aspf=r; pct=100`;
}

async function checkDmarc(domain, resolver) {
  let recs;
  try {
    recs = (await txtRecords(resolver, `_dmarc.${domain}`)).filter((r) => /^v=DMARC1/i.test(r.trim()));
  } catch {
    return { status: 'error', record: null, message: 'DNS lookup failed for the DMARC record.' };
  }
  if (!recs.length) {
    return { status: 'fail', record: null, message: 'No DMARC record. Gmail and Yahoo require DMARC for bulk senders.', fix: suggestDmarc(domain), fixName: `_dmarc.${domain}` };
  }
  if (recs.length > 1) return { status: 'fail', record: recs.join(' | '), message: 'Multiple DMARC records found — keep only one.', fix: suggestDmarc(domain), fixName: `_dmarc.${domain}` };
  const tags = parseTags(recs[0]);
  const p = (tags.p || '').toLowerCase();
  if (!['none', 'quarantine', 'reject'].includes(p)) return { status: 'fail', record: recs[0], message: 'DMARC record has no valid p= policy.', fix: suggestDmarc(domain), fixName: `_dmarc.${domain}` };
  const note = p === 'none'
    ? 'Policy "none" (monitoring only). This satisfies mailbox-provider requirements; move to quarantine once reports look clean.'
    : `Policy "${p}" is enforced.`;
  return { status: 'pass', record: recs[0], details: { policy: p, rua: tags.rua || null }, message: `DMARC found. ${note}${tags.rua ? '' : ' Add rua= to receive aggregate reports.'}` };
}

// ===================================================================== MX / PTR / tracking
async function checkMx(domain, resolver) {
  try {
    const mx = await mxRecords(resolver, domain);
    if (!mx.length) return { status: 'fail', message: 'No MX record — replies to this domain cannot be delivered.', records: [] };
    return { status: 'pass', message: `${mx.length} MX record(s): ${mx.map((m) => m.exchange).join(', ')}`, records: mx };
  } catch {
    return { status: 'error', message: 'DNS lookup failed for MX records.' };
  }
}

/** One PTR + forward-confirmation attempt with a given resolver. */
async function ptrWith(ip, resolver) {
  let names = [];
  try {
    names = await resolver.reverse(ip);
  } catch (err) {
    if (!isNotFound(err)) return { error: true, names: [] };
  }
  // Fully qualified names first: a bare "server13" usually comes from the
  // server's own hosts file, not from public DNS.
  names = [...names].sort((a, b) => Number(b.includes('.')) - Number(a.includes('.')));
  for (const n of names) {
    try {
      const a = await aRecords(resolver, n);
      if (a.includes(ip)) return { confirmed: n, names };
    } catch { /* ignore */ }
  }
  return { names };
}

/**
 * Reverse DNS check (FR-HC-1). Receiving mail servers use public DNS, while a
 * shared host's local resolver often answers PTR queries with a short internal
 * name. When the local answer is not forward-confirmed, the check is repeated
 * against public resolvers (`publicResolver`) before reporting a problem.
 */
async function checkPtr(ip, resolver, publicResolver = null) {
  if (!ip) return { status: 'warn', message: 'Sending IP unknown, so reverse DNS could not be checked.' };
  let r = await ptrWith(ip, resolver);
  if (!r.confirmed && publicResolver) {
    const pub = await ptrWith(ip, publicResolver);
    if (pub.confirmed || pub.names.length) r = pub;
  }
  if (r.confirmed) return { status: 'pass', message: `${ip} → ${r.confirmed} (forward-confirmed).`, hostname: r.confirmed };
  if (r.error && !r.names.length) return { status: 'error', message: 'Reverse DNS lookup failed.' };
  if (!r.names.length) return { status: 'fail', message: `No PTR (reverse DNS) record for ${ip}. Ask your hosting provider to set one matching the mail server hostname.` };
  return { status: 'warn', message: `${ip} → ${r.names[0]}, but that hostname does not resolve back to ${ip}.`, hostname: r.names[0] };
}

async function checkTracking(domain, resolver) {
  if (!domain.tracking_host) return { status: 'warn', message: 'No custom tracking domain. Links and pixels use the app host, which does not align with your sending domain.' };
  let resolves = false;
  try {
    resolves = (await aRecords(resolver, domain.tracking_host)).length > 0;
    if (!resolves) resolves = (await resolver.resolveCname(domain.tracking_host).catch(() => [])).length > 0;
  } catch { /* ignore */ }
  if (domain.tracking_verified_at) return { status: 'pass', message: `${domain.tracking_host} is verified.` };
  return { status: 'warn', message: resolves ? `${domain.tracking_host} resolves but is not verified yet.` : `${domain.tracking_host} does not resolve yet.` };
}

/** Points per DNS check used in the DNS-only score shown on cards. */
const DNS_WEIGHTS = { spf: 30, dkim: 30, dmarc: 15, mx: 10, ptr: 10, tracking: 5 };

function statusPoints(status, max) {
  if (status === 'pass') return max;
  if (status === 'warn') return Math.round(max / 2);
  return 0;
}

/**
 * Run all DNS checks for a domain row.
 * @returns {Promise<{checked_at:number, ip:string|null, ip_source:string, checks:object, score:number}>}
 */
async function checkDomain(domain, { resolver, publicResolver } = {}) {
  // Public resolvers are only used for real runs; tests inject their own resolver.
  if (!resolver) {
    resolver = getResolver();
    if (publicResolver === undefined) publicResolver = createResolver({ servers: ['1.1.1.1', '8.8.8.8'] });
  }
  const { ip, source } = await discoverSendingIp(domain, { resolver });
  const [spf, dkim, dmarc, mx, ptr, tracking] = await Promise.all([
    checkSpf(domain.name, ip, resolver).catch((e) => ({ status: 'error', message: e.message })),
    checkDkim(domain.name, domain.dkim_selector || 'x', resolver).catch((e) => ({ status: 'error', message: e.message })),
    checkDmarc(domain.name, resolver).catch((e) => ({ status: 'error', message: e.message })),
    checkMx(domain.name, resolver).catch((e) => ({ status: 'error', message: e.message })),
    checkPtr(ip, resolver, publicResolver || null).catch((e) => ({ status: 'error', message: e.message })),
    checkTracking(domain, resolver).catch((e) => ({ status: 'error', message: e.message })),
  ]);
  const checks = { spf, dkim, dmarc, mx, ptr, tracking };
  const score = Object.entries(DNS_WEIGHTS).reduce((s, [k, w]) => s + statusPoints(checks[k].status, w), 0);
  return { checked_at: now(), ip, ip_source: source, checks, score };
}

// ===================================================================== stats
function inIds(qb, column, ids) {
  return qb.whereIn(column, ids.length ? ids : [-1]);
}

/** Sent/bounced counts for mailboxes since a timestamp (campaign + manual mail). */
async function bounceStats(mailboxIds, since) {
  const base = () => inIds(db('outbound_messages'), 'mailbox_id', mailboxIds).whereIn('kind', ['campaign', 'manual']);
  const sentRow = await base().where((w) => w.where('sent_at', '>=', since).orWhere('bounced_at', '>=', since))
    .where((w) => w.where('status', 'sent').orWhereNotNull('bounce_type')).count({ n: '*' }).first();
  const bRow = await base().whereNotNull('bounce_type').where((w) => w.where('bounced_at', '>=', since).orWhere('sent_at', '>=', since))
    .count({ n: '*' }).first();
  return { sent: Number(sentRow?.n || 0), bounced: Number(bRow?.n || 0) };
}

async function unsubStats(mailboxIds, since) {
  const row = await db('events as e').join('outbound_messages as o', 'o.id', 'e.outbound_message_id')
    .where('e.type', 'unsubscribe').andWhere('e.occurred_at', '>=', since)
    .whereIn('o.mailbox_id', mailboxIds.length ? mailboxIds : [-1]).count({ n: '*' }).first();
  return Number(row?.n || 0);
}

async function warmupInboxStats(mailboxIds, since) {
  const rows = await inIds(db('warmup_messages'), 'from_mailbox_id', mailboxIds).where('sent_at', '>=', since)
    .whereIn('landed_folder', ['inbox', 'spam']).select('landed_folder').count({ n: '*' }).groupBy('landed_folder');
  const out = { total: 0, inbox: 0 };
  for (const r of rows) { out.total += Number(r.n); if (r.landed_folder === 'inbox') out.inbox += Number(r.n); }
  return out;
}

async function placementInboxStats(mailboxIds, since) {
  const rows = await db('placement_results as r').join('placement_tests as t', 't.id', 'r.test_id')
    .whereIn('t.mailbox_id', mailboxIds.length ? mailboxIds : [-1]).andWhere('t.created_at', '>=', since).whereNotNull('r.folder')
    .select('r.folder').count({ n: '*' }).groupBy('r.folder');
  const out = { total: 0, inbox: 0 };
  for (const r of rows) {
    out.total += Number(r.n);
    if (['inbox', 'promotions', 'updates'].includes(r.folder)) out.inbox += Number(r.n);
  }
  return out;
}

/** Gather all score inputs for a set of mailboxes + their domain. */
async function scoreInputs(domain, mailboxIds) {
  const t = now();
  const dns = j(domain?.dns_json, null);
  const bl = j(domain?.blacklist_json, null);
  const bounce = await bounceStats(mailboxIds, t - 7 * DAY);
  const unsubscribed = await unsubStats(mailboxIds, t - 30 * DAY);
  const b30 = await bounceStats(mailboxIds, t - 30 * DAY);
  const warmup = await warmupInboxStats(mailboxIds, t - 14 * DAY);
  const placement = await placementInboxStats(mailboxIds, t - 30 * DAY);
  return { dns, blacklist: bl, bounce, unsub: { delivered: Math.max(0, b30.sent - b30.bounced), unsubscribed }, warmup, placement };
}

// ===================================================================== score
const MAJOR_LISTS = new Set(['spamhaus_zen', 'spamhaus_dbl', 'barracuda', 'spamcop']);

/** Summarize blacklist_json -> { checked, listed: [...], majorListed: bool }. */
function blacklistSummary(bl) {
  if (!bl || !Array.isArray(bl.results)) return { checked: false, listed: [], majorListed: false };
  const listed = bl.results.filter((r) => r.listed);
  return { checked: true, listed, majorListed: listed.some((r) => r.major || MAJOR_LISTS.has(r.list)), checked_at: bl.checked_at };
}

function factor(key, label, max, points, status, message, fix = null) {
  return { key, label, max, points: Math.max(0, Math.min(max, Math.round(points))), status, message, fix };
}

/**
 * Compute a 0-100 health score with an explainable factor breakdown (FR-HC-3).
 * @param {{dns?:object, blacklist?:object, bounce?:{sent:number,bounced:number}, unsub?:{delivered:number,unsubscribed:number},
 *          warmup?:{total:number,inbox:number}, placement?:{total:number,inbox:number}}} input
 * @returns {{score:number, factors:object[]}}
 */
function computeHealthScore(input = {}) {
  const factors = [];
  const checks = input.dns?.checks || null;
  const dnsFactor = (key, label, max) => {
    const c = checks?.[key];
    if (!c) return factor(key, label, max, 0, 'unknown', 'Not checked yet — run DNS checks.');
    return factor(key, label, max, statusPoints(c.status, max), c.status, c.message, c.fix || null);
  };
  factors.push(dnsFactor('spf', 'SPF', 15));
  factors.push(dnsFactor('dkim', 'DKIM', 15));
  factors.push(dnsFactor('dmarc', 'DMARC', 10));
  factors.push(dnsFactor('mx', 'MX (replies)', 5));
  factors.push(dnsFactor('ptr', 'Reverse DNS', 5));

  const bl = blacklistSummary(input.blacklist);
  if (!bl.checked) factors.push(factor('blacklist', 'Blacklists', 20, 15, 'unknown', 'Not checked yet.'));
  else if (bl.majorListed) factors.push(factor('blacklist', 'Blacklists', 20, 0, 'fail', `Listed on ${bl.listed.map((r) => r.name || r.list).join(', ')}.`, 'Request delisting (see Blacklists page) and pause sending until resolved.'));
  else if (bl.listed.length) factors.push(factor('blacklist', 'Blacklists', 20, 10, 'warn', `Listed on minor list(s): ${bl.listed.map((r) => r.name || r.list).join(', ')}.`, 'Request delisting; minor lists have limited impact.'));
  else factors.push(factor('blacklist', 'Blacklists', 20, 20, 'pass', 'Not listed on any monitored blacklist.'));

  const sent = input.bounce?.sent || 0;
  const bRate = sent ? (input.bounce.bounced || 0) / sent : 0;
  const pctTxt = (x) => `${(x * 100).toFixed(1)}%`;
  if (sent < 20) factors.push(factor('bounce', 'Bounce rate (7d)', 15, 15, 'unknown', `Not enough sends yet (${sent}).`));
  else if (bRate <= 0.02) factors.push(factor('bounce', 'Bounce rate (7d)', 15, 15, 'pass', `${pctTxt(bRate)} of ${sent} sends bounced.`));
  else if (bRate <= 0.03) factors.push(factor('bounce', 'Bounce rate (7d)', 15, 10, 'warn', `${pctTxt(bRate)} bounce rate.`, 'Validate lists before sending; keep bounces under 2%.'));
  else if (bRate <= 0.05) factors.push(factor('bounce', 'Bounce rate (7d)', 15, 5, 'warn', `${pctTxt(bRate)} bounce rate — close to the 5% auto-pause threshold.`, 'Enable "valid only" validation policy and clean your lists.'));
  else factors.push(factor('bounce', 'Bounce rate (7d)', 15, 0, 'fail', `${pctTxt(bRate)} bounce rate — above 5%.`, 'Stop sending to unvalidated lists; mailbox is auto-paused at this level.'));

  const delivered = input.unsub?.delivered || 0;
  const uRate = delivered ? (input.unsub.unsubscribed || 0) / delivered : 0;
  if (delivered < 50) factors.push(factor('unsub', 'Unsubscribe rate (30d)', 5, 5, 'unknown', 'Not enough data yet.'));
  else if (uRate <= 0.01) factors.push(factor('unsub', 'Unsubscribe rate (30d)', 5, 5, 'pass', `${pctTxt(uRate)} unsubscribed.`));
  else if (uRate <= 0.02) factors.push(factor('unsub', 'Unsubscribe rate (30d)', 5, 3, 'warn', `${pctTxt(uRate)} unsubscribed.`, 'Tighten targeting and personalize openers.'));
  else factors.push(factor('unsub', 'Unsubscribe rate (30d)', 5, 0, 'fail', `${pctTxt(uRate)} unsubscribed — a spam-complaint signal.`, 'Review list quality and messaging.'));

  const total = (input.warmup?.total || 0) + (input.placement?.total || 0);
  const inbox = (input.warmup?.inbox || 0) + (input.placement?.inbox || 0);
  const iRate = total ? inbox / total : 0;
  if (total < 5) factors.push(factor('inbox', 'Inbox placement', 10, 7, 'unknown', 'No warm-up or placement data yet.', 'Add seed accounts and run a placement test.'));
  else if (iRate >= 0.9) factors.push(factor('inbox', 'Inbox placement', 10, 10, 'pass', `${pctTxt(iRate)} landed in the inbox (${total} checks).`));
  else if (iRate >= 0.75) factors.push(factor('inbox', 'Inbox placement', 10, 7, 'warn', `${pctTxt(iRate)} inbox rate.`, 'Keep warm-up running and reduce volume.'));
  else if (iRate >= 0.5) factors.push(factor('inbox', 'Inbox placement', 10, 4, 'warn', `${pctTxt(iRate)} inbox rate.`, 'Lower daily volume, remove links/images, keep warming.'));
  else factors.push(factor('inbox', 'Inbox placement', 10, 0, 'fail', `Only ${pctTxt(iRate)} reached the inbox.`, 'Pause campaigns, keep warm-up running and fix authentication.'));

  const score = factors.reduce((s, f) => s + f.points, 0);
  return { score: Math.max(0, Math.min(100, score)), factors };
}

/** Health for one mailbox (stored on mailboxes.health_score). */
async function computeMailboxHealth(mailbox) {
  const domain = mailbox.domain_id ? await db('domains').where({ id: mailbox.domain_id }).first() : null;
  const r = computeHealthScore(await scoreInputs(domain, [Number(mailbox.id)]));
  await db('mailboxes').where({ id: mailbox.id }).update({ health_score: r.score });
  return r;
}

/** Health for a domain across all its mailboxes (stored on domains.health_score). */
async function computeDomainHealth(domain) {
  const ids = await domainMailboxIds(domain.id);
  const r = computeHealthScore(await scoreInputs(domain, ids));
  await db('domains').where({ id: domain.id }).update({ health_score: r.score, updated_at: now() });
  return r;
}

// ===================================================================== jobs & guards
/** Job: run DNS checks for one domain and store results. */
async function runDnsCheckJob({ domainId } = {}, { resolver } = {}) {
  const domain = await db('domains').where({ id: domainId }).first();
  if (!domain) return { skipped: 'domain not found' };
  const result = await checkDomain(domain, { resolver });
  const t = now();
  const patch = { dns_json: js(result), last_dns_check_at: t, updated_at: t };
  await db('domains').where({ id: domain.id }).update(patch);
  await insertId('dns_checks', { domain_id: domain.id, results_json: js(result), score: result.score, checked_at: t });
  const fresh = await db('domains').where({ id: domain.id }).first();
  await computeDomainHealth(fresh);
  for (const mb of await db('mailboxes').where({ domain_id: domain.id })) await computeMailboxHealth(mb);
  return { score: result.score, ip: result.ip };
}

async function recentlyNotified(type, link, since) {
  const row = await db('notifications').where({ type, link }).andWhere('created_at', '>=', since).first();
  return !!row;
}

async function pauseMailbox(mb, reason, type) {
  const t = now();
  await db('mailboxes').where({ id: mb.id }).update({ status: 'paused', last_error: reason, last_error_at: t, updated_at: t });
  await audit(null, 'mailbox.auto_paused', { entity: 'mailbox', entityId: mb.id, meta: { reason } });
  await notify({ admins: true, type, title: `Mailbox ${mb.email} was auto-paused`, body: reason, link: `/mailboxes/${mb.id}` });
  log.warn({ mailbox: mb.email, reason }, 'mailbox auto-paused');
}

/**
 * Guard rules (FR-HC-4 / FR-ROT-6): pause mailboxes with 7-day bounce rate > 5% (min 20 sends)
 * or whose domain/IP is on a major blacklist; warn above 3%. Returns number paused.
 */
async function applyGuards() {
  const t = now();
  let paused = 0;
  const mailboxes = await db('mailboxes').whereIn('status', ['active', 'warming']);
  const domains = new Map((await db('domains').select('id', 'name', 'blacklist_json')).map((d) => [Number(d.id), d]));
  for (const mb of mailboxes) {
    const { sent, bounced } = await bounceStats([Number(mb.id)], t - 7 * DAY);
    const rate = sent ? bounced / sent : 0;
    if (sent >= 20 && rate > 0.05) {
      await pauseMailbox(mb, `Auto-paused: 7-day bounce rate ${(rate * 100).toFixed(1)}% (${bounced}/${sent}) is above 5%. Clean your lead list, then resume.`, 'mailbox_error');
      paused++;
      continue;
    }
    const d = domains.get(Number(mb.domain_id));
    const bl = blacklistSummary(j(d?.blacklist_json, null));
    if (bl.majorListed) {
      await pauseMailbox(mb, `Auto-paused: ${d.name} or its sending IP is listed on ${bl.listed.filter((r) => r.major || MAJOR_LISTS.has(r.list)).map((r) => r.name || r.list).join(', ')}. Request delisting, then resume.`, 'blacklist');
      paused++;
      continue;
    }
    if (sent >= 20 && rate > 0.03) {
      const link = `/mailboxes/${mb.id}`;
      if (!(await recentlyNotified('health_warning', link, t - DAY))) {
        await notify({ admins: true, type: 'health_warning', title: `High bounce rate on ${mb.email}`, body: `7-day bounce rate is ${(rate * 100).toFixed(1)}%. Mailboxes are auto-paused above 5%.`, link });
      }
    }
  }
  return paused;
}

/** Move mailboxes out of 'warming' once their warm-up period ends (FR-WU-7). */
async function promoteWarming() {
  const t = now();
  const rows = await db('mailboxes').where({ status: 'warming' });
  let n = 0;
  for (const mb of rows) {
    if (!mb.warming_until) {
      await db('mailboxes').where({ id: mb.id }).update({ warming_until: Number(mb.created_at || t) + WARMING_DAYS_DEFAULT * DAY });
      continue;
    }
    if (Number(mb.warming_until) <= t) {
      await db('mailboxes').where({ id: mb.id }).update({ status: 'active', ramp_started_at: mb.ramp_started_at || t, updated_at: t });
      n++;
    }
  }
  return n;
}

/** Daily health worker step: DNS + blacklist checks for every domain, scores, guards. */
async function runDailyHealth({ deadline = now() + 300000 } = {}) {
  let items = await promoteWarming();
  const { runBlacklistJob } = require('./blacklist');
  const domains = await db('domains').orderBy('last_dns_check_at', 'asc');
  for (const d of domains) {
    if (now() > deadline - 5000) break;
    const hasMailboxes = await db('mailboxes').where({ domain_id: d.id }).first();
    if (!hasMailboxes) continue;
    try {
      await runDnsCheckJob({ domainId: d.id });
      items++;
    } catch (err) {
      log.error({ err, domain: d.name }, 'dns check failed');
    }
    if (now() > deadline - 5000) break;
    try {
      await runBlacklistJob({ domainId: d.id });
    } catch (err) {
      log.error({ err, domain: d.name }, 'blacklist check failed');
    }
  }
  items += await applyGuards();
  return items;
}

module.exports = {
  parseSpf, ipInCidr, evaluateSpf, suggestSpf, checkSpf, parseTags, checkDkim, checkDmarc, suggestDmarc, checkMx, checkPtr,
  checkTracking, checkDomain, computeHealthScore, computeMailboxHealth, computeDomainHealth, scoreInputs, bounceStats,
  blacklistSummary, applyGuards, promoteWarming, runDnsCheckJob, runDailyHealth, DNS_WEIGHTS, MAJOR_LISTS, WARMING_DAYS_DEFAULT,
};
