'use strict';
/**
 * Free, local email validation pipeline (FR-VAL-1..5):
 *   syntax -> typo suggestion -> disposable list -> MX (fallback A) -> role address
 *   -> optional SMTP RCPT probe with catch-all detection (off by default).
 * Results are cached 30 days in validation_cache and mirrored onto leads.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { db, now } = require('../../db');
const { normalizeEmail, isValidEmail, domainOf, localPart, isRoleAddress } = require('../../lib/email');
const { randomAlnum } = require('../../lib/crypto');
const { getResolver, mxRecords, aRecords, isNotFound } = require('./dns');
const log = require('../../lib/logger')('validation');

const CACHE_MS = 30 * 86400000;

let disposable = null;
/** Lazily loaded Set of disposable domains. */
function disposableDomains() {
  if (!disposable) {
    const txt = fs.readFileSync(path.join(__dirname, 'data', 'disposable.txt'), 'utf8');
    disposable = new Set(txt.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#')));
  }
  return disposable;
}

/** Is the domain (or a parent domain) a known disposable provider? */
function isDisposable(domain) {
  const set = disposableDomains();
  const parts = String(domain).toLowerCase().split('.');
  for (let i = 0; i < parts.length - 1; i++) if (set.has(parts.slice(i).join('.'))) return true;
  return false;
}

const TYPOS = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gnail.com': 'gmail.com', 'gmail.co': 'gmail.com',
  'gmail.cm': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.om': 'gmail.com',
  'gmil.com': 'gmail.com', 'gmsil.com': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmail.net': 'gmail.com', 'googlemail.co': 'googlemail.com',
  'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'hotamil.com': 'hotmail.com', 'hotmai.com': 'hotmail.com',
  'hotmail.con': 'hotmail.com', 'hotmil.com': 'hotmail.com', 'homail.com': 'hotmail.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'yhoo.com': 'yahoo.com', 'yahho.com': 'yahoo.com',
  'outlok.com': 'outlook.com', 'outllook.com': 'outlook.com', 'outlook.co': 'outlook.com', 'outlook.con': 'outlook.com', 'outloo.com': 'outlook.com',
  'iclod.com': 'icloud.com', 'icloud.co': 'icloud.com', 'icoud.com': 'icloud.com', 'icloud.con': 'icloud.com',
  'aol.co': 'aol.com', 'aol.con': 'aol.com', 'protonmail.co': 'protonmail.com', 'live.co': 'live.com',
};

/** Suggested corrected address for common domain typos, or null. */
function typoSuggestion(email) {
  const d = domainOf(email);
  const fixed = TYPOS[d] || (/\.(con|cmo|cpm|vom|xom)$/.test(d) ? d.replace(/\.(con|cmo|cpm|vom|xom)$/, '.com') : null);
  return fixed ? `${localPart(email)}@${fixed}` : null;
}

// --------------------------------------------------------------- SMTP probe
const lastProbe = new Map();
const PROBE_MIN_GAP_MS = 10000;

/**
 * Minimal RCPT TO probe (never sends DATA). Resolves { code, message } for the given recipient
 * and optionally a random recipient (catch-all detection).
 */
function smtpProbe(mxHost, recipients, { heloDomain = 'localhost', fromAddr = `postmaster@localhost`, timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: mxHost, port: 25 });
    const results = [];
    let buf = '';
    let stage = 'greeting';
    let idx = 0;
    const done = (err) => {
      try { sock.write('QUIT\r\n'); } catch { /* ignore */ }
      sock.destroy();
      resolve(err ? { error: err.message || String(err), results } : { results });
    };
    sock.setTimeout(timeout, () => done(new Error('timeout')));
    sock.on('error', (err) => done(err));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\r\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!/^\d{3} /.test(line)) continue; // wait for the last line of multi-line replies
        const code = Number(line.slice(0, 3));
        if (stage === 'greeting') {
          if (code !== 220) return done(new Error(line));
          stage = 'ehlo'; sock.write(`EHLO ${heloDomain}\r\n`);
        } else if (stage === 'ehlo') {
          if (code !== 250) return done(new Error(line));
          stage = 'mail'; sock.write(`MAIL FROM:<${fromAddr}>\r\n`);
        } else if (stage === 'mail') {
          if (code !== 250) return done(new Error(line));
          stage = 'rcpt'; sock.write(`RCPT TO:<${recipients[idx]}>\r\n`);
        } else if (stage === 'rcpt') {
          results.push({ rcpt: recipients[idx], code, message: line.slice(4) });
          idx++;
          if (idx < recipients.length) sock.write(`RCPT TO:<${recipients[idx]}>\r\n`);
          else return done();
        }
      }
    });
  });
}

async function probeAddress(email, mx, probeFn) {
  const domain = domainOf(email);
  const last = lastProbe.get(domain) || 0;
  if (now() - last < PROBE_MIN_GAP_MS) return { status: null, reason: 'probe_rate_limited' };
  lastProbe.set(domain, now());
  const random = `${randomAlnum(14).toLowerCase()}@${domain}`;
  const r = await probeFn(mx, [email, random]);
  if (r.error || !r.results?.length) return { status: 'unknown', reason: 'smtp_probe_failed' };
  const [main, rnd] = r.results;
  if (main.code >= 500 && main.code < 600) return { status: 'invalid', reason: 'mailbox_not_found' };
  if (main.code >= 400) return { status: 'unknown', reason: 'smtp_temporary_error' };
  if (rnd && rnd.code >= 200 && rnd.code < 300) return { status: 'risky', reason: 'catch_all' };
  return { status: 'valid', reason: 'smtp_accepted' };
}

// --------------------------------------------------------------- main pipeline
async function readCache(email) {
  const row = await db('validation_cache').where({ email }).first();
  if (row && Number(row.checked_at) > now() - CACHE_MS) return { status: row.status, reason: row.reason, suggestion: row.suggestion, cached: true };
  return null;
}

async function writeResult(email, r) {
  const t = now();
  await db('validation_cache').insert({ email, status: r.status, reason: r.reason || null, suggestion: r.suggestion || null, checked_at: t })
    .onConflict('email').merge(['status', 'reason', 'suggestion', 'checked_at']);
  await db('leads').where({ email }).update({ validation_status: r.status, validation_reason: (r.reason || '').slice(0, 191), validated_at: t, updated_at: t });
}

/**
 * Validate an email address.
 * @param {string} email
 * @param {{useCache?: boolean, smtpProbe?: boolean, resolver?: object, probe?: Function, persist?: boolean}} [opts]
 * @returns {Promise<{status:'valid'|'risky'|'invalid'|'unknown', reason:string, suggestion:string|null}>}
 */
async function validateEmail(email, { useCache = true, smtpProbe: doProbe = false, resolver, probe, persist = true } = {}) {
  const e = normalizeEmail(email);
  if (!isValidEmail(e)) {
    const r = { status: 'invalid', reason: 'syntax', suggestion: null };
    if (persist && e && e.length <= 191) await writeResult(e, r);
    return r;
  }
  if (useCache) {
    const c = await readCache(e);
    if (c) return { status: c.status, reason: c.reason, suggestion: c.suggestion };
  }
  const r = await evaluate(e, { doProbe, resolver: resolver || getResolver(), probe });
  if (persist) await writeResult(e, r);
  return r;
}

async function evaluate(e, { doProbe, resolver, probe }) {
  const domain = domainOf(e);
  const suggestion = typoSuggestion(e);
  if (isDisposable(domain)) return { status: 'invalid', reason: 'disposable', suggestion };

  let mx;
  try {
    mx = await mxRecords(resolver, domain);
  } catch (err) {
    return { status: 'unknown', reason: 'dns_error', suggestion };
  }
  if (mx.length === 1 && (mx[0].exchange === '' || mx[0].exchange === '.')) {
    return { status: 'invalid', reason: 'null_mx', suggestion };
  }
  let mailHost = mx[0]?.exchange || null;
  if (!mailHost) {
    let a;
    try {
      a = await aRecords(resolver, domain);
    } catch (err) {
      return { status: isNotFound(err) ? 'invalid' : 'unknown', reason: 'dns_error', suggestion };
    }
    if (!a.length) return { status: 'invalid', reason: suggestion ? 'possible_typo' : 'no_mail_server', suggestion };
    mailHost = domain;
  }
  if (suggestion) return { status: 'risky', reason: 'possible_typo', suggestion };
  if (isRoleAddress(e)) return { status: 'risky', reason: 'role_address', suggestion: null };

  if (doProbe) {
    const probeFn = probe || ((host, rcpts) => smtpProbe(host, rcpts));
    try {
      const p = await probeAddress(e, mailHost, probeFn);
      if (p.status) return { status: p.status, reason: p.reason, suggestion: null };
    } catch (err) {
      log.debug({ err: err.message, domain }, 'smtp probe failed');
      return { status: 'unknown', reason: 'smtp_probe_failed', suggestion: null };
    }
  }
  return { status: 'valid', reason: 'mx_ok', suggestion: null };
}

/**
 * Job handler: validate leads (by id) or raw emails. Processes until the job deadline and re-queues the rest.
 * @param {{leadIds?: number[], emails?: string[], smtpProbe?: boolean}} payload
 */
async function runValidationJob(payload = {}, job = {}) {
  const deadline = job.deadline || now() + 30000;
  let emails = (payload.emails || []).map(normalizeEmail).filter(Boolean);
  if (payload.leadIds?.length) {
    for (let i = 0; i < payload.leadIds.length; i += 500) {
      const rows = await db('leads').whereIn('id', payload.leadIds.slice(i, i + 500)).pluck('email');
      emails.push(...rows);
    }
  }
  emails = [...new Set(emails)];
  let done = 0;
  const counts = { valid: 0, risky: 0, invalid: 0, unknown: 0 };
  for (const e of emails) {
    if (now() > deadline - 1000) break;
    const r = await validateEmail(e, { smtpProbe: !!payload.smtpProbe });
    counts[r.status] = (counts[r.status] || 0) + 1;
    done++;
  }
  const remaining = emails.slice(done);
  if (remaining.length) {
    const { enqueue } = require('../../services/jobs');
    await enqueue('validation.run', { emails: remaining, smtpProbe: !!payload.smtpProbe });
  }
  return { processed: done, remaining: remaining.length, counts };
}

/** Human explanation for a validation reason code. */
const REASON_TEXT = {
  syntax: 'Not a valid email address format.',
  disposable: 'Disposable / temporary email provider.',
  null_mx: 'Domain explicitly does not accept email (null MX).',
  no_mail_server: 'Domain has no mail server (no MX or A record).',
  dns_error: 'DNS lookup failed or timed out; try again later.',
  possible_typo: 'Domain looks like a typo of a common provider.',
  role_address: 'Role-based address (info@, sales@…) — lower reply rates and higher complaint risk.',
  mailbox_not_found: 'Recipient server rejected the mailbox.',
  catch_all: 'Domain accepts all addresses (catch-all); mailbox cannot be confirmed.',
  smtp_probe_failed: 'Could not complete the SMTP check.',
  smtp_temporary_error: 'Recipient server returned a temporary error.',
  smtp_accepted: 'Recipient server accepted the mailbox.',
  mx_ok: 'Domain has a working mail server.',
  probe_rate_limited: 'Mail server found; SMTP probe skipped (rate limit).',
};

module.exports = { validateEmail, runValidationJob, typoSuggestion, isDisposable, smtpProbe, REASON_TEXT };
