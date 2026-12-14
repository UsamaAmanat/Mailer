'use strict';
/**
 * Notification emails (FR-NTF-2): individual emails (job 'notify.email') and a
 * once-a-day digest for users who chose it. Sent via the system mailbox; silently
 * skipped when none is configured.
 */
const { db, now, j } = require('../../db');
const config = require('../../config');
const { getSetting, setSetting } = require('../../services/settings');
const { sendSystemEmail } = require('../../services/systemMail');

const DIGEST_KEY = 'digest_last_sent';

function linkFor(n) {
  if (!n.link) return '';
  return /^https?:\/\//.test(n.link) ? n.link : `${config.appUrl}${n.link}`;
}

/** Job handler: email one notification to its user. */
async function sendNotificationEmailJob({ notificationId }) {
  const n = await db('notifications').where({ id: notificationId }).first();
  if (!n) return { skipped: 'missing' };
  const user = await db('users').where({ id: n.user_id, is_active: 1 }).first();
  if (!user) return { skipped: 'inactive user' };
  const link = linkFor(n);
  const text = [n.title, '', n.body || '', link ? `\nOpen: ${link}` : '', '\n—\nYou can change email notifications in Account → Notifications.'].join('\n');
  const sent = await sendSystemEmail({ to: user.email, subject: `[Mailer] ${n.title}`, text });
  return { sent };
}

/**
 * Send a daily digest to every user with prefs.digest = true (at most once per ~20 h).
 * @returns {Promise<number>} digests sent
 */
async function sendDailyDigests({ deadline = now() + 30000 } = {}) {
  const lastSent = (await getSetting(DIGEST_KEY, {})) || {};
  const users = await db('users').where({ is_active: 1 }).whereNotNull('notif_prefs_json').select('id', 'email', 'name', 'notif_prefs_json');
  let count = 0;
  const t = now();
  for (const u of users) {
    if (now() >= deadline) break;
    const prefs = j(u.notif_prefs_json, {});
    if (!prefs.digest) continue;
    const since = Number(lastSent[u.id]) || t - 86400000;
    if (t - since < 20 * 3600000) continue;
    const types = Object.entries(prefs.email || {}).filter(([, on]) => on).map(([k]) => k);
    if (!types.length) continue;
    const items = await db('notifications').where({ user_id: u.id }).whereIn('type', types)
      .andWhere('created_at', '>', since).orderBy('created_at', 'desc').limit(100);
    lastSent[u.id] = t;
    if (!items.length) continue;
    const lines = items.map((n) => `• ${n.title}${n.body ? ` — ${String(n.body).slice(0, 160)}` : ''}${n.link ? `\n  ${linkFor(n)}` : ''}`);
    const sent = await sendSystemEmail({
      to: u.email,
      subject: `[Mailer] Daily summary: ${items.length} update${items.length === 1 ? '' : 's'}`,
      text: `Hi ${u.name || ''},\n\nHere is what happened in the last day:\n\n${lines.join('\n')}\n\n${config.appUrl}/notifications`,
    }).catch(() => false);
    if (sent) count++;
  }
  await setSetting(DIGEST_KEY, lastSent);
  return count;
}

module.exports = { sendNotificationEmailJob, sendDailyDigests };
