'use strict';
/**
 * SMTP/IMAP connectivity for mailboxes and seed accounts.
 * Credentials are decrypted only here, in memory, right before use.
 */
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { ImapFlow } = require('imapflow');
const { decrypt } = require('../lib/crypto');

const SMTP_TIMEOUTS = { connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 60000 };

/** Build nodemailer transport options for a mailbox row. */
function smtpOptions(mb) {
  const port = Number(mb.smtp_port) || 465;
  const secure = mb.smtp_secure === undefined ? port === 465 : !!Number(mb.smtp_secure);
  return {
    host: mb.smtp_host,
    port,
    secure,
    requireTLS: !secure && port !== 25,
    auth: { user: mb.smtp_user || mb.email, pass: decrypt(mb.smtp_pass_enc) || '' },
    tls: { servername: mb.smtp_host, minVersion: 'TLSv1.2' },
    name: (mb.email || '').split('@')[1] || undefined, // EHLO name = sending domain
    ...SMTP_TIMEOUTS,
  };
}

/** Create a (non-pooled) SMTP transport. Call transport.close() when done. */
function createSmtpTransport(mb, extra = {}) {
  return nodemailer.createTransport({ ...smtpOptions(mb), ...extra });
}

/** Create an IMAP client for a mailbox or seed-account row. Call connect()/logout(). */
function createImapClient(acct) {
  const port = Number(acct.imap_port) || 993;
  const secure = acct.imap_secure === undefined ? port === 993 : !!Number(acct.imap_secure);
  return new ImapFlow({
    host: acct.imap_host,
    port,
    secure,
    auth: { user: acct.imap_user || acct.email, pass: decrypt(acct.imap_pass_enc) || '' },
    tls: { servername: acct.imap_host, minVersion: 'TLSv1.2' },
    logger: false,
    emitLogs: false,
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 90000,
    disableAutoIdle: true,
  });
}

/** Verify SMTP login. Resolves { ok, error }. */
async function testSmtp(mb) {
  const t = createSmtpTransport(mb);
  try {
    await t.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  } finally {
    t.close();
  }
}

/** Verify IMAP login and list special folders. Resolves { ok, error, folders }. */
async function testImap(acct) {
  const c = createImapClient(acct);
  try {
    await c.connect();
    const folders = await findSpecialFolders(c);
    const st = await c.status('INBOX', { messages: true, uidNext: true });
    await c.logout();
    return { ok: true, folders, inbox: st };
  } catch (err) {
    try { c.close(); } catch { /* ignore */ }
    return { ok: false, error: describeError(err) };
  }
}

/** Find Sent/Junk/Trash folders using SPECIAL-USE, falling back to common names. */
async function findSpecialFolders(client) {
  const list = await client.list();
  const bySpecial = (flag) => list.find((f) => f.specialUse === flag)?.path || null;
  const byName = (re) => list.find((f) => re.test(f.path) || re.test(f.name || ''))?.path || null;
  return {
    sent: bySpecial('\\Sent') || byName(/^(INBOX[./])?(sent|sent items|sent messages|sent mail|gesendet)/i),
    junk: bySpecial('\\Junk') || byName(/^(INBOX[./])?(junk|spam|bulk|junk e-?mail)/i),
    trash: bySpecial('\\Trash') || byName(/^(INBOX[./])?(trash|deleted|deleted items|bin)/i),
    all: list.map((f) => f.path),
  };
}

/** Build a raw RFC 822 message Buffer from nodemailer message options. */
function buildRaw(mailOptions) {
  return new Promise((resolve, reject) => {
    new MailComposer(mailOptions).compile().build((err, buf) => (err ? reject(err) : resolve(buf)));
  });
}

/** Append a raw message to the mailbox's Sent folder (FR-MBX-10, FR-UBX-4). */
async function appendToSent(mb, raw) {
  const c = createImapClient(mb);
  try {
    await c.connect();
    const folder = mb.imap_sent_folder || (await findSpecialFolders(c)).sent || 'Sent';
    await c.append(folder, raw, ['\\Seen']);
    await c.logout();
    return true;
  } catch (err) {
    try { c.close(); } catch { /* ignore */ }
    throw err;
  }
}

/** Human-readable error text from SMTP/IMAP/network errors. */
function describeError(err) {
  if (!err) return 'Unknown error';
  const parts = [];
  if (err.responseCode) parts.push(String(err.responseCode));
  if (err.code && !/^E(AUTH|ENVELOPE|MESSAGE)$/.test(err.code)) parts.push(err.code);
  parts.push(err.response || err.responseText || err.message || String(err));
  if (err.authenticationFailed || err.code === 'EAUTH') parts.push('(authentication failed - check username/password)');
  return parts.join(' ').slice(0, 500);
}

/** Classify an SMTP send error: 'hard' (5xx recipient), 'soft' (4xx), 'connection' (auth/network). */
function classifySmtpError(err) {
  const code = Number(err?.responseCode) || 0;
  if (err?.code === 'EAUTH' || err?.authenticationFailed) return 'connection';
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ECONNRESET', 'EPROTOCOL', 'ETLS'].includes(err?.code)) return 'connection';
  if (code >= 500 && code < 600) {
    // 5xx on MAIL FROM / auth / relay often indicates a sender-side problem
    if (/sender|relay|authenticat|quota exceeded for sender|rate limit|too many/i.test(err.response || '')) return 'connection';
    return 'hard';
  }
  if (code >= 400 && code < 500) return 'soft';
  return 'connection';
}

module.exports = {
  smtpOptions, createSmtpTransport, createImapClient, testSmtp, testImap, findSpecialFolders,
  buildRaw, appendToSent, describeError, classifySmtpError,
};
