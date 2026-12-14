'use strict';
/**
 * In-app notifications (FR-NTF-1) + email notification jobs (FR-NTF-2) +
 * outbound webhook events (FR-NTF-3).
 *
 * notify({ userIds?, admins?, type, title, body?, link? })
 *   - userIds: explicit recipients
 *   - admins: true -> all active admins (added to userIds)
 * emitWebhook(event, payload) queues delivery to every active webhook subscribed to `event`.
 *
 * Notification types: reply_interested, reply_meeting, mailbox_error, blacklist, campaign_completed,
 *                     import_done, import_failed, health_warning, system
 */
const { db, now, j } = require('../db');
const log = require('../lib/logger')('notify');

async function notify({ userIds = [], admins = false, type, title, body = null, link = null }) {
  try {
    const ids = new Set((userIds || []).filter(Boolean).map(Number));
    if (admins) {
      const rows = await db('users').where({ role: 'admin', is_active: 1 }).select('id');
      rows.forEach((r) => ids.add(Number(r.id)));
    }
    if (!ids.size) return 0;
    const t = now();
    const users = await db('users').whereIn('id', [...ids]).where({ is_active: 1 }).select('id', 'notif_prefs_json');
    for (const u of users) {
      const [nid] = await db('notifications').insert({ user_id: u.id, type, title: String(title).slice(0, 255), body, link, created_at: t });
      const prefs = j(u.notif_prefs_json, {});
      if (prefs.email && prefs.email[type] && !prefs.digest) {
        const { enqueue } = require('./jobs');
        await enqueue('notify.email', { notificationId: Number(nid) });
      }
    }
    return users.length;
  } catch (err) {
    log.error({ err }, 'notify failed');
    return 0;
  }
}

async function emitWebhook(event, payload) {
  try {
    const hooks = await db('webhooks').where({ is_active: 1 });
    const { enqueue } = require('./jobs');
    for (const h of hooks) {
      const events = j(h.events_json, []);
      if (events.includes(event) || events.includes('*')) {
        await enqueue('webhook.deliver', { webhookId: h.id, event, payload, ts: now() }, { maxAttempts: 5 });
      }
    }
  } catch (err) {
    log.error({ err, event }, 'emitWebhook failed');
  }
}

module.exports = { notify, emitWebhook };
