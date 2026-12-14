'use strict';
/** express-session store backed by the `sessions` table (portable MySQL/SQLite). */
const session = require('express-session');
const { db, now } = require('../db');

class KnexSessionStore extends session.Store {
  constructor({ ttlMs = 7 * 86400000 } = {}) {
    super();
    this.ttlMs = ttlMs;
    this.lastCleanup = 0;
  }

  expiresFor(sess) {
    const exp = sess?.cookie?.expires ? new Date(sess.cookie.expires).getTime() : now() + this.ttlMs;
    return Number.isFinite(exp) ? exp : now() + this.ttlMs;
  }

  get(sid, cb) {
    db('sessions').where({ sid }).first()
      .then((row) => {
        if (!row || Number(row.expires) < now()) return cb(null, null);
        try { cb(null, JSON.parse(row.sess)); } catch (e) { cb(null, null); }
      })
      .catch(cb);
  }

  set(sid, sess, cb) {
    const row = { sid, sess: JSON.stringify(sess), expires: this.expiresFor(sess) };
    db('sessions').insert(row).onConflict('sid').merge(['sess', 'expires'])
      .then(() => { this.maybeCleanup(); cb && cb(null); })
      .catch((e) => cb && cb(e));
  }

  touch(sid, sess, cb) {
    db('sessions').where({ sid }).update({ expires: this.expiresFor(sess) })
      .then(() => cb && cb(null))
      .catch((e) => cb && cb(e));
  }

  destroy(sid, cb) {
    db('sessions').where({ sid }).del().then(() => cb && cb(null)).catch((e) => cb && cb(e));
  }

  maybeCleanup() {
    if (now() - this.lastCleanup < 3600000) return;
    this.lastCleanup = now();
    db('sessions').where('expires', '<', now()).del().catch(() => {});
  }
}

module.exports = KnexSessionStore;
