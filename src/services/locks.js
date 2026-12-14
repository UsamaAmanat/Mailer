'use strict';
/**
 * Portable named locks (REQ-ARCH-1). Works on MySQL and SQLite via an atomic
 * conditional UPDATE on worker_locks.
 */
const { db, now } = require('../db');
const { randomAlnum } = require('../lib/crypto');

async function acquireLock(name, ttlMs) {
  const owner = randomAlnum(16);
  await db('worker_locks').insert({ name, owner: null, locked_until: 0 }).onConflict('name').ignore();
  const t = now();
  const updated = await db('worker_locks')
    .where({ name })
    .andWhere('locked_until', '<', t)
    .update({ owner, locked_until: t + ttlMs });
  return updated === 1 ? owner : null;
}

async function releaseLock(name, owner) {
  if (!owner) return;
  await db('worker_locks').where({ name, owner }).update({ owner: null, locked_until: 0 });
}

async function extendLock(name, owner, ttlMs) {
  await db('worker_locks').where({ name, owner }).update({ locked_until: now() + ttlMs });
}

module.exports = { acquireLock, releaseLock, extendLock };
