'use strict';
/**
 * Inbox sync worker (FR-IN-1/2/8, NFR-R-3). Called by the cron "inbox" worker:
 *   runInboxTick({ deadline }) -> number of messages processed
 *
 * For each mailbox (least recently synced first) it syncs INBOX and the Junk
 * folder incrementally by UID, tracking UIDVALIDITY. The first sync (or a
 * UIDVALIDITY change) only looks at the last 14 days.
 */
const { simpleParser } = require('mailparser');
const { db, now } = require('../../db');
const log = require('../../lib/logger')('worker:inbox');
const { createImapClient, findSpecialFolders, describeError } = require('../../services/mail');
const { getSetting } = require('../../services/settings');
const { processParsedMessage } = require('./processor');
const { DEFAULT_CATEGORY_RULES } = require('./rules');

const FIRST_SYNC_DAYS = 14;
const MAX_PER_FOLDER = 200;
const SAFETY_MS = 4000;

/** Sync one folder. Returns number of messages processed. */
async function syncFolder(client, mailbox, path, cols, { deadline, rules }) {
  const lock = await client.getMailboxLock(path);
  let processed = 0;
  try {
    const box = client.mailbox;
    const uidValidity = String(box.uidValidity ?? '');
    const storedValidity = mailbox[cols.validity] ? String(mailbox[cols.validity]) : '';
    let lastUid = Number(mailbox[cols.lastUid]) || 0;
    let uids;
    if (!storedValidity || storedValidity !== uidValidity) {
      lastUid = 0;
      const since = new Date(now() - FIRST_SYNC_DAYS * 86400000);
      uids = (await client.search({ since }, { uid: true })) || [];
    } else if (Number(box.exists) === 0) {
      uids = [];
    } else {
      uids = (await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
    }
    uids = uids.map(Number).filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, MAX_PER_FOLDER);
    let maxUid = lastUid;
    for (const uid of uids) {
      if (now() > deadline - SAFETY_MS) break;
      try {
        const head = await client.fetchOne(String(uid), { uid: true, headers: ['x-wu-token'] }, { uid: true });
        const isWarmup = head && head.headers && /x-wu-token\s*:/i.test(head.headers.toString('utf8'));
        if (!isWarmup) {
          const msg = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
          if (msg && msg.source) {
            const parsed = await simpleParser(msg.source, { skipImageLinks: true, maxHtmlLengthToParse: 2 * 1024 * 1024 });
            await processParsedMessage(mailbox, parsed, { folder: path, uid, uidvalidity: uidValidity, rules });
            processed++;
          }
        }
      } catch (err) {
        log.warn({ err: err.message, mailbox: mailbox.email, folder: path, uid }, 'message processing failed');
      }
      maxUid = Math.max(maxUid, uid);
      if (processed % 10 === 0) {
        await db('mailboxes').where({ id: mailbox.id }).update({ [cols.validity]: uidValidity, [cols.lastUid]: maxUid });
      }
    }
    await db('mailboxes').where({ id: mailbox.id }).update({ [cols.validity]: uidValidity, [cols.lastUid]: maxUid });
  } finally {
    lock.release();
  }
  return processed;
}

/** Sync INBOX and Junk for one mailbox. Returns number processed. */
async function syncMailbox(mailbox, { deadline, rules }) {
  const client = createImapClient(mailbox);
  let processed = 0;
  try {
    await client.connect();
    let junk = mailbox.imap_junk_folder;
    if (junk === null || junk === undefined || mailbox.imap_sent_folder === null || mailbox.imap_sent_folder === undefined) {
      const f = await findSpecialFolders(client);
      junk = f.junk || '';
      await db('mailboxes').where({ id: mailbox.id }).update({ imap_junk_folder: junk, imap_sent_folder: f.sent || '' });
    }
    processed += await syncFolder(client, mailbox, 'INBOX', { validity: 'imap_uidvalidity', lastUid: 'imap_last_uid' }, { deadline, rules });
    if (junk && now() < deadline - SAFETY_MS) {
      try {
        processed += await syncFolder(client, mailbox, junk, { validity: 'imap_junk_uidvalidity', lastUid: 'imap_junk_last_uid' }, { deadline, rules });
      } catch (err) {
        log.warn({ err: err.message, mailbox: mailbox.email, folder: junk }, 'junk sync failed');
      }
    }
    await db('mailboxes').where({ id: mailbox.id }).update({ imap_last_sync_at: now(), imap_last_error: null });
    await client.logout();
  } catch (err) {
    try { client.close(); } catch { /* ignore */ }
    const msg = describeError(err);
    log.warn({ mailbox: mailbox.email, err: msg }, 'imap sync failed');
    await db('mailboxes').where({ id: mailbox.id }).update({ imap_last_error: msg.slice(0, 1000) });
  }
  return processed;
}

/**
 * Inbox tick: sync all IMAP-enabled mailboxes until the deadline.
 * @param {{deadline:number}} opts
 * @returns {Promise<number>} messages processed
 */
async function runInboxTick({ deadline = now() + 90000 } = {}) {
  const mailboxes = await db('mailboxes').whereNot({ status: 'disabled' }).whereNotNull('imap_host').andWhere('imap_host', '<>', '')
    .orderByRaw('CASE WHEN imap_last_sync_at IS NULL THEN 0 ELSE 1 END').orderBy('imap_last_sync_at', 'asc');
  const rules = await getSetting('category_rules', DEFAULT_CATEGORY_RULES);
  let total = 0;
  for (const mb of mailboxes) {
    if (now() > deadline - SAFETY_MS) break;
    total += await syncMailbox(mb, { deadline, rules });
  }
  return total;
}

module.exports = { runInboxTick, syncMailbox };
