'use strict';
/**
 * Background worker orchestration (SRS §3.3). Each worker run:
 *   - takes a named lock (skips if another run is active)
 *   - records a worker_runs row (status page, FR-SET-5)
 *   - runs its steps until the time budget (deadline) is spent
 *
 * Module step contracts (all receive { deadline } and return a number of items processed):
 *   send:     jobs.runJobs, engine.runSendTick
 *   inbox:    inbox/worker.runInboxTick
 *   maintain: engine.runMaintenance, deliverability/warmup.runWarmupTick,
 *             reports/rollup.runRollup, leads/importer.runScheduledResyncs, housekeeping
 *   health:   deliverability/health.runDailyHealth, settings/retention.runRetention
 */
const fs = require('fs');
const path = require('path');
const { db, now, js } = require('./db');
const config = require('./config');
const log = require('./lib/logger')('worker');
const { acquireLock, releaseLock } = require('./services/locks');

function step(name, loader) {
  return { name, loader };
}

const WORKERS = {
  send: {
    budget: () => config.budgets.send,
    steps: [
      step('jobs', () => ({ fn: require('./services/jobs').runJobs, share: 0.25 })),
      step('engine.send', () => ({ fn: require('./modules/engine').runSendTick })),
    ],
  },
  inbox: {
    budget: () => config.budgets.inbox,
    steps: [step('inbox.sync', () => ({ fn: require('./modules/inbox/worker').runInboxTick }))],
  },
  maintain: {
    budget: () => config.budgets.maintain,
    steps: [
      step('engine.maintenance', () => ({ fn: require('./modules/engine').runMaintenance, share: 0.3 })),
      step('warmup', () => ({ fn: require('./modules/deliverability/warmup').runWarmupTick, share: 0.4 })),
      step('rollup', () => ({ fn: require('./modules/reports/rollup').runRollup, share: 0.2 })),
      step('imports.resync', () => ({ fn: require('./modules/leads/importer').runScheduledResyncs, share: 0.1 })),
      step('housekeeping', () => ({ fn: housekeeping })),
    ],
  },
  health: {
    budget: () => config.budgets.health,
    steps: [
      step('deliverability.health', () => ({ fn: require('./modules/deliverability/health').runDailyHealth, share: 0.6 })),
      step('retention', () => ({ fn: require('./modules/settings/retention').runRetention, share: 0.5 })),
      step('rollup.backfill', () => {
        const { runRollup } = require('./modules/reports/rollup');
        return { fn: (o) => runRollup({ ...o, days: 7 }) };
      }),
    ],
  },
};

/** Delete old worker_runs, finished jobs, expired sessions; rotate oversized logs. */
async function housekeeping() {
  const t = now();
  let n = 0;
  n += await db('worker_runs').where('started_at', '<', t - 14 * 86400000).del();
  n += await db('jobs').whereIn('status', ['done']).andWhere('finished_at', '<', t - 7 * 86400000).del();
  n += await db('jobs').whereIn('status', ['failed']).andWhere('finished_at', '<', t - 30 * 86400000).del();
  n += await db('sessions').where('expires', '<', t).del();
  try {
    for (const f of fs.readdirSync(config.dirs.logs)) {
      const p = path.join(config.dirs.logs, f);
      const st = fs.statSync(p);
      if (/\.log$/.test(f) && st.size > 20 * 1024 * 1024) {
        fs.renameSync(p, `${p}.${new Date().toISOString().slice(0, 10)}`);
      } else if (/\.log\.\d{4}-\d{2}-\d{2}$/.test(f) && t - st.mtimeMs > 14 * 86400000) {
        fs.unlinkSync(p);
      }
    }
  } catch { /* no logs dir */ }
  return n;
}

/** Run one worker by name. Returns { ok, worker, status, items, steps }. */
async function runWorker(name) {
  const def = WORKERS[name];
  if (!def) return { ok: false, error: `Unknown worker: ${name}` };
  const budget = def.budget();
  const started = now();
  const deadline = started + budget;
  const owner = await acquireLock(`worker:${name}`, budget + 60000);
  if (!owner) {
    log.info({ worker: name }, 'skipped: previous run still active');
    return { ok: true, worker: name, status: 'skipped' };
  }
  const [runId] = await db('worker_runs').insert({ worker: name, started_at: started, status: 'running' });
  let items = 0;
  const stepResults = {};
  const errors = [];
  try {
    const n = def.steps.length;
    for (let i = 0; i < n; i++) {
      const s = def.steps[i];
      const remaining = deadline - now();
      if (remaining <= 1000) break;
      let loaded;
      try {
        loaded = s.loader();
      } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') { stepResults[s.name] = 'not installed'; continue; }
        throw err;
      }
      if (typeof loaded.fn !== 'function') { stepResults[s.name] = 'not implemented'; continue; }
      const stepDeadline = loaded.share ? Math.min(deadline, now() + Math.max(2000, remaining * loaded.share)) : deadline;
      try {
        const r = await loaded.fn({ deadline: stepDeadline });
        const c = Number(r) || 0;
        items += c;
        stepResults[s.name] = c;
      } catch (err) {
        log.error({ err, worker: name, step: s.name }, 'worker step failed');
        errors.push(`${s.name}: ${err.message}`);
        stepResults[s.name] = 'error';
      }
    }
  } finally {
    const fin = now();
    await db('worker_runs').where({ id: runId }).update({
      finished_at: fin, duration_ms: fin - started, items,
      status: errors.length ? 'error' : 'ok',
      error: errors.length ? errors.join('\n').slice(0, 4000) : null,
      meta_json: js(stepResults),
    });
    await releaseLock(`worker:${name}`, owner);
  }
  log.info({ worker: name, items, ms: now() - started, steps: stepResults }, 'worker run finished');
  return { ok: errors.length === 0, worker: name, status: errors.length ? 'error' : 'ok', items, steps: stepResults };
}

module.exports = { runWorker, WORKERS, housekeeping };
