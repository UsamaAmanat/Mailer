'use strict';
/** Domain helpers shared by health, blacklist and placement checks. */
const net = require('net');
const { db, now } = require('../../db');
const { getResolver, aRecords, mxRecords } = require('./dns');

/** Find or create a domains row for a domain name; returns its id. */
async function ensureDomain(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return null;
  const t = now();
  await db('domains').insert({ name: n, created_at: t, updated_at: t }).onConflict('name').ignore();
  const row = await db('domains').where({ name: n }).first();
  return row ? Number(row.id) : null;
}

/**
 * Determine the IPv4 address mail for this domain is sent from.
 * Order: domains.sending_ip (manual or learned from headers) -> mailbox SMTP host A record
 * -> mail.<domain> A record -> first MX host A record.
 * @returns {Promise<{ip: string|null, source: string}>}
 */
async function discoverSendingIp(domain, { resolver = getResolver() } = {}) {
  if (domain.sending_ip && net.isIPv4(domain.sending_ip)) return { ip: domain.sending_ip, source: 'configured' };
  const hosts = [];
  const mb = await db('mailboxes').where({ domain_id: domain.id }).whereNotNull('smtp_host').first();
  if (mb?.smtp_host) hosts.push([mb.smtp_host, 'smtp_host']);
  hosts.push([`mail.${domain.name}`, 'mail_subdomain']);
  for (const [host, source] of hosts) {
    if (net.isIPv4(host)) return { ip: host, source };
    try {
      const a = await aRecords(resolver, host);
      if (a.length) return { ip: a[0], source };
    } catch { /* try next */ }
  }
  try {
    const mx = await mxRecords(resolver, domain.name);
    if (mx[0]) {
      const a = await aRecords(resolver, mx[0].exchange);
      if (a.length) return { ip: a[0], source: 'mx' };
    }
  } catch { /* ignore */ }
  return { ip: null, source: 'unknown' };
}

/** Mailbox ids belonging to a domain. */
async function domainMailboxIds(domainId) {
  return (await db('mailboxes').where({ domain_id: domainId }).pluck('id')).map(Number);
}

module.exports = { ensureDomain, discoverSendingIp, domainMailboxIds };
