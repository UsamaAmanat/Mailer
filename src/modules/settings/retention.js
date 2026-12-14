'use strict';
/**
 * Data retention (CMP-3) + daily digests. Runs from the daily `health` worker.
 *   - events older than retention.events_days are deleted
 *   - inbound message bodies older than retention.inbound_days are blanked (metadata kept)
 *   - read notifications older than 90 days are deleted
 *   - expired reset/invite tokens are cleared
 *   - rotated log files older than retention.logs_days are removed
 */
const fs = require('fs');
const path = require('path');
const { db, now } = require('../../db');
const config = require('../../config');
const { getSetting } = require('../../services/settings');
const { sendDailyDigests } = require('./notifications');

const BATCH = 2000;
const DAY = 86400000;

async function deleteInBatches(table, applyWhere, deadline) {
  let total = 0;
  while (now() < deadline) {
    const ids = await applyWhere(db(table)).limit(BATCH).pluck('id');
    if (!ids.length) break;
    total += await db(table).whereIn('id', ids).del();
    if (ids.length < BATCH) break;
  }
  return total;
}

/**
 * @param {{deadline?:number}} opts
 * @returns {Promise<number>} items removed/updated
 */
async function runRetention({ deadline = now() + 60000 } = {}) {
  const r = await getSetting('retention');
  const t = now();
  let n = 0;

  const eventsDays = Math.max(7, Number(r.events_days) || 365);
  n += await deleteInBatches('events', (qb) => qb.where('occurred_at', '<', t - eventsDays * DAY), deadline);

  const inboundDays = Math.max(7, Number(r.inbound_days) || 730);
  while (now() < deadline) {
    const ids = await db('inbound_messages').where('received_at', '<', t - inboundDays * DAY)
      .where((w) => w.whereNotNull('text_body').orWhereNotNull('html_body').orWhereNotNull('reply_text'))
      .limit(BATCH).pluck('id');
    if (!ids.length) break;
    n += await db('inbound_messages').whereIn('id', ids).update({ text_body: null, html_body: null, reply_text: null, headers_json: null });
    if (ids.length < BATCH) break;
  }

  if (now() < deadline) {
    n += await deleteInBatches('notifications', (qb) => qb.whereNotNull('read_at').andWhere('created_at', '<', t - 90 * DAY), deadline);
  }
  if (now() < deadline) {
    n += await db('users').whereNotNull('reset_token').andWhere('reset_expires_at', '<', t).update({ reset_token: null, reset_expires_at: null });
    n += await db('users').whereNotNull('invite_token').andWhere('invite_expires_at', '<', t - 30 * DAY).update({ invite_token: null });
  }

  const logsDays = Math.max(1, Number(r.logs_days) || 14);
  try {
    for (const f of fs.readdirSync(config.dirs.logs)) {
      if (!/\.log\.\d{4}-\d{2}-\d{2}$/.test(f)) continue;
      const p = path.join(config.dirs.logs, f);
      if (t - fs.statSync(p).mtimeMs > logsDays * DAY) { fs.unlinkSync(p); n++; }
    }
  } catch { /* no log dir */ }

  if (now() < deadline) {
    try { n += await sendDailyDigests({ deadline }); } catch { /* digests are best-effort */ }
  }
  return n;
}

module.exports = { runRetention };
