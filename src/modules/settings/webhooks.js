'use strict';
/**
 * Outbound webhooks (FR-NTF-3). Delivery runs as a queued job ('webhook.deliver').
 * Request: POST JSON { event, ts, data }
 * Headers: X-Mailer-Event, X-Mailer-Delivery (job-independent id), X-Mailer-Signature: sha256=<hex HMAC of raw body>
 */
const crypto = require('crypto');
const { db, now } = require('../../db');
const { decrypt, randomAlnum } = require('../../lib/crypto');

const WEBHOOK_EVENTS = [
  ['reply.received', 'A lead replied'],
  ['reply.categorized', 'A reply was categorized'],
  ['lead.status_changed', 'A lead was stopped, paused or completed'],
  ['meeting.booked', 'A meeting was booked'],
  ['*', 'All events'],
];

/** Compute the signature header value for a raw body and secret. */
function signBody(body, secret) {
  return 'sha256=' + crypto.createHmac('sha256', String(secret || '')).update(body).digest('hex');
}

/**
 * Deliver one webhook event. Throws on network error / non-2xx so the job queue retries.
 * @param {{webhookId:number, event:string, payload:any, ts?:number}} p
 */
async function deliverWebhookJob({ webhookId, event, payload, ts }) {
  const hook = await db('webhooks').where({ id: webhookId }).first();
  if (!hook) return { skipped: 'deleted' };
  if (!hook.is_active && event !== 'ping') return { skipped: 'inactive' };
  const body = JSON.stringify({ event, ts: ts || now(), data: payload ?? null });
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'Mailer-Webhooks/1.0',
    'X-Mailer-Event': event,
    'X-Mailer-Delivery': randomAlnum(20),
    'X-Mailer-Signature': signBody(body, decrypt(hook.secret_enc)),
  };
  let status = 'error';
  let error = null;
  try {
    const res = await fetch(hook.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    status = String(res.status);
    if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
    try { await res.arrayBuffer(); } catch { /* drain */ }
  } catch (err) {
    error = err.name === 'TimeoutError' ? 'Timed out after 10s' : (err.cause?.code || err.message || String(err));
  }
  await db('webhooks').where({ id: hook.id }).update({
    last_status: status, last_error: error ? String(error).slice(0, 500) : null, last_called_at: now(), updated_at: now(),
  });
  if (error) throw new Error(`Webhook ${hook.id} delivery failed: ${error}`);
  return { status };
}

module.exports = { deliverWebhookJob, signBody, WEBHOOK_EVENTS };
