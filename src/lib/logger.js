'use strict';
/**
 * Structured logging (pino). Logs go to stdout and to logs/<name>.log.
 * Usage: const log = require('../lib/logger')('sender'); log.info({ id }, 'sent');
 */
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const config = require('../config');

const cache = new Map();

function createLogger(name = 'app') {
  if (cache.has(name)) return cache.get(name);
  let logger;
  if (config.isTest) {
    logger = pino({ level: 'silent' });
  } else {
    const streams = [{ stream: process.stdout }];
    try {
      fs.mkdirSync(config.dirs.logs, { recursive: true });
      const file = name.startsWith('worker') ? 'worker' : 'app';
      streams.push({ stream: pino.destination({ dest: path.join(config.dirs.logs, `${file}.log`), sync: false, mkdir: true }) });
    } catch { /* stdout only */ }
    logger = pino({ level: config.logLevel, base: { mod: name }, timestamp: pino.stdTimeFunctions.isoTime }, pino.multistream(streams));
  }
  cache.set(name, logger);
  return logger;
}

module.exports = createLogger;
