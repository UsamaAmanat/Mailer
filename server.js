'use strict';
// CloudLinux counts threads toward the account's process limit (NPROC); keep
// libuv's pool small (default 4). Must be set before the pool starts on first use.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '2';
/**
 * Web entry point (DirectAdmin "Setup Node.js App" startup file / Passenger).
 * Runs pending migrations on boot, then starts the HTTP server.
 */
const config = require('./src/config');
const { db } = require('./src/db');
const { createApp } = require('./src/web/app');
const log = require('./src/lib/logger')('server');

// Log anything that escapes a handler. An uncaught exception leaves the process
// in an unknown state, so exit and let LiteSpeed start a fresh one on the next request.
process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled promise rejection'));
process.on('uncaughtException', (err) => {
  log.error({ err }, 'uncaught exception; exiting so LiteSpeed restarts the app');
  setTimeout(() => process.exit(1), 500).unref();
});

async function start() {
  try {
    const [, files] = await db.migrate.latest();
    if (files.length) log.info({ files }, 'migrations applied');
  } catch (err) {
    log.error({ err }, 'migration failed on boot');
  }
  const app = createApp();
  const server = app.listen(config.port, () => {
    log.info(`Mailer listening on port ${config.port} (${config.env}) - ${config.appUrl}`);
  });
  // LiteSpeed (lsnode) stops an idle app by closing its HTTP server
  // ("lsnode: no request in 300 seconds, exit"). Open handles such as the DB
  // pool would otherwise keep the process alive as a nameless leftover that
  // LiteSpeed may still route requests to, so every request hangs. Exit for real.
  server.on('close', () => {
    log.info('HTTP server closed; exiting');
    db.destroy().catch(() => {}).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
  const shutdown = () => {
    server.close(() => db.destroy().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start();
