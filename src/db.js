'use strict';
/**
 * Database access (Knex). The schema is portable between MySQL/MariaDB
 * (production) and SQLite (local development & tests):
 *   - all timestamps are BIGINT epoch milliseconds (UTC)
 *   - JSON is stored as TEXT; use j()/js() helpers
 *   - booleans are 0/1 integers
 *   - aggregate results (SUM) can come back as strings on MySQL: wrap in Number()
 */
const knex = require('knex');
const config = require('./config');

const db = knex(config.db);

/** Current time in epoch ms. */
const now = () => Date.now();

/** Parse JSON text safely, returning `def` on null/invalid. */
function j(value, def = null) {
  if (value === null || value === undefined || value === '') return def;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return def; }
}

/** Serialize to JSON text (null stays null). */
function js(value) {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

/** Insert a row and return its new id on both MySQL and SQLite. */
async function insertId(table, row, trx) {
  const q = (trx || db)(table);
  const res = await q.insert(row);
  return Array.isArray(res) ? Number(res[0]) : Number(res);
}

/** Read a single count from a query builder, e.g. count(db('x').where(...)). */
async function count(qb) {
  const row = await qb.clone().clearSelect().clearOrder().count({ n: '*' }).first();
  return Number(row ? row.n : 0);
}

const isSqlite = () => db.client.config.client === 'better-sqlite3';

module.exports = { db, now, j, js, insertId, count, isSqlite };
