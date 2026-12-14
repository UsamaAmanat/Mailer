'use strict';
/**
 * Lightweight DB-backed job queue processed by the cron workers.
 * enqueue(type, payload, { runAt, maxAttempts }) -> id
 *
 * Handlers are registered here by type and lazily required, so modules do not
 * need to be loaded unless a job of their type exists. A handler is
 * `async (payload, job) => result` and may throw to retry (with backoff).
 */
const { db, now, j, js, insertId } = require('../db');
const log = require('../lib/logger')('worker:jobs');

const HANDLERS = {
  'import.process': () => require('../modules/leads/importer').processImportJob,
  'import.resync': () => require('../modules/leads/importer').resyncImportJob,
  'validation.run': () => require('../modules/deliverability/validation').runValidationJob,
  'dns.check': () => require('../modules/deliverability/health').runDnsCheckJob,
  'blacklist.check': () => require('../modules/deliverability/blacklist').runBlacklistJob,
  'placement.send': () => require('../modules/deliverability/placement').sendPlacementJob,
  'placement.collect': () => require('../modules/deliverability/placement').collectPlacementJob,
  'mailbox.test': () => require('../modules/mailboxes/service').testMailboxJob,
  'webhook.deliver': () => require('../modules/settings/webhooks').deliverWebhookJob,
  'notify.email': () => require('../modules/settings/notifications').sendNotificationEmailJob,
};

async function enqueue(type, payload = {}, { runAt = now(), maxAttempts = 3 } = {}) {
  if (!HANDLERS[type]) throw new Error(`Unknown job type: ${type}`);
  return insertId('jobs', {
    type, payload_json: js(payload), status: 'queued', run_at: runAt, attempts: 0,
    max_attempts: maxAttempts, created_at: now(),
  });
}

/** Process due jobs until the deadline. Returns number processed. */
async function runJobs({ deadline = now() + 15000, types = null } = {}) {
  let processed = 0;
  // Recover jobs stuck in "running" (worker killed) for > 15 minutes.
  await db('jobs').where({ status: 'running' }).andWhere('locked_at', '<', now() - 15 * 60000)
    .update({ status: 'queued', locked_at: null });

  while (now() < deadline) {
    const q = db('jobs').where({ status: 'queued' }).andWhere('run_at', '<=', now()).orderBy('run_at').orderBy('id').first();
    if (types) q.whereIn('type', types);
    const job = await q;
    if (!job) break;
    const claimed = await db('jobs').where({ id: job.id, status: 'queued' })
      .update({ status: 'running', locked_at: now(), attempts: job.attempts + 1 });
    if (!claimed) continue;
    processed++;
    try {
      const handler = HANDLERS[job.type] && HANDLERS[job.type]();
      if (typeof handler !== 'function') throw new Error(`No handler implemented for ${job.type}`);
      const result = await handler(j(job.payload_json, {}), { ...job, deadline });
      await db('jobs').where({ id: job.id }).update({ status: 'done', finished_at: now(), result_json: js(result ?? null), last_error: null });
    } catch (err) {
      const attempts = job.attempts + 1;
      const failed = attempts >= job.max_attempts;
      log.warn({ err: err.message, jobId: job.id, type: job.type, attempts }, 'job failed');
      await db('jobs').where({ id: job.id }).update({
        status: failed ? 'failed' : 'queued',
        last_error: String(err.message || err).slice(0, 2000),
        run_at: now() + Math.min(3600000, 60000 * 2 ** attempts),
        finished_at: failed ? now() : null,
        locked_at: null,
      });
    }
  }
  return processed;
}

module.exports = { enqueue, runJobs, JOB_TYPES: Object.keys(HANDLERS) };
