#!/usr/bin/env node
'use strict';
/**
 * Cron entry point.
 *   node bin/worker.js send       (every minute)
 *   node bin/worker.js inbox      (every 2 minutes)
 *   node bin/worker.js maintain   (every 15 minutes)
 *   node bin/worker.js health     (daily)
 *   node bin/worker.js loop       (development: runs all workers on their intervals in one process)
 */
const { runWorker } = require('../src/workers');
const { db } = require('../src/db');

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
