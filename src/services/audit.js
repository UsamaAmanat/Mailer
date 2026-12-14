'use strict';
/** Audit log (FR-SET-2). audit(req|null, action, { entity, entityId, meta, userId }) */
const { db, now, js } = require('../db');
const log = require('../lib/logger')('audit');

async function audit(req, action, { entity = null, entityId = null, meta = null, userId = null } = {}) {
  try {
    await db('audit_log').insert({
      user_id: userId ?? req?.user?.id ?? null,
      action,
      entity,
      entity_id: entityId,
      ip: req?.ip ?? null,
      meta_json: js(meta),
      created_at: now(),
    });
  } catch (err) {
    log.error({ err, action }, 'audit write failed');
  }
}

module.exports = { audit };
