'use strict';
/**
 * System emails (password reset, invites, notification emails) are sent through
 * the mailbox selected in Settings -> General -> "System mailbox".
 */
const { db } = require('../db');
const { getSetting } = require('./settings');
const { createSmtpTransport } = require('./mail');

async function systemMailbox() {
  const general = await getSetting('general');
  if (!general.system_mailbox_id) return null;
  return db('mailboxes').where({ id: general.system_mailbox_id }).whereNot({ status: 'disabled' }).first();
}

/** Send a system email. Returns true when sent, false when no system mailbox is configured. */
async function sendSystemEmail({ to, subject, text, html = null }) {
  const mb = await systemMailbox();
  if (!mb) return false;
  const t = createSmtpTransport(mb);
  try {
    await t.sendMail({
      from: { name: mb.display_name || 'Mailer', address: mb.email },
      to, subject, text, html: html || undefined,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return true;
  } finally {
    t.close();
  }
}

module.exports = { sendSystemEmail, systemMailbox };
