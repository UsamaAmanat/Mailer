'use strict';
/**
 * Web entry point (DirectAdmin "Setup Node.js App" startup file / Passenger).
 * Runs pending migrations on boot, then starts the HTTP server.
 */
const config = require('./src/config');
const { db } = require('./src/db');
const { createApp } = require('./src/web/app');
const log = require('./src/lib/logger')('server');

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
  const shutdown = () => {
    server.close(() => db.destroy().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start();
