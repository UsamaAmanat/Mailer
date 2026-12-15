#!/usr/bin/env node
'use strict';
// CloudLinux counts threads toward the account's process limit (NPROC). libuv's
// default pool is 4 threads; a short cron run needs far fewer. Must run before
// anything touches the file system or DNS (the pool starts on first use).
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '2';
/**
 * Cron entry point.
 *   node bin/worker.js send       (every minute)
 *   node bin/worker.js inbox      (every 2 minutes)
 *   node bin/worker.js maintain   (every 15 minutes)
 *   node bin/worker.js health     (daily)
 *   node bin/worker.js loop       (development: runs all workers on their intervals in one process)
 */
const { runWorker, WORKERS } = require('../src/workers');
const { db } = require('../src/db');

/**
 * Hard stop for a single cron run. Steps already respect their time budget, but
 * a hung network call (database, SMTP, IMAP, DNS) could otherwise keep the
 * process alive forever; cron would then pile up one stuck process per tick until
 * the hosting account hits its process limit and the web app stops answering too.
 * The kill fires before the worker lock (budget + 60 s) expires, so two runs of
 * the same worker never overlap.
 */
function armHardStop(name) {
  const def = WORKERS[name];
  if (!def) return;
  const limitMs = def.budget() + 45000;
  setTimeout(() => {
    console.error(`${new Date().toISOString()} worker ${name}: exceeded ${Math.round(limitMs / 1000)} s, forcing exit`);
    process.exit(1);
  }, limitMs).unref();
}

const INTERVALS = { send: 60000, inbox: 120000, maintain: 900000, health: 86400000 };

async function loop() {
  console.log('Worker loop started (Ctrl+C to stop).');
  const last = {};
  let stopping = false;
  process.on('SIGINT', () => { stopping = true; console.log('Stopping after current run...'); });
  while (!stopping) {
    for (const [name, every] of Object.entries(INTERVALS)) {
      if (stopping) break;
      if (!last[name] || Date.now() - last[name] >= every) {
        last[name] = Date.now();
        try {
          const r = await runWorker(name);
          console.log(new Date().toISOString(), name, JSON.stringify(r));
        } catch (err) {
          console.error(name, 'failed:', err);
        }
      }
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

(async () => {
  const name = process.argv[2];
  try {
    if (name === 'loop') await loop();
    else if (name) {
      armHardStop(name);
      const r = await runWorker(name);
      console.log(JSON.stringify(r));
      if (!r.ok && r.status !== 'skipped') process.exitCode = 1;
    } else {
      console.error('Usage: node bin/worker.js <send|inbox|maintain|health|loop>');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('Worker crashed:', err);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
})();
