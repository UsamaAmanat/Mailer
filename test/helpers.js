'use strict';
/**
 * Test helpers. Every test file runs in its own process (node --test) with an
 * in-memory SQLite database (NODE_ENV=test).
 */
process.env.NODE_ENV = 'test';
process.env.DB_CLIENT = 'better-sqlite3';

const bcrypt = require('bcryptjs');
const { db, now, insertId, js } = require('../src/db');
const { encrypt } = require('../src/lib/crypto');

let migrated = false;
async function setupDb() {
  if (!migrated) {
    await db.migrate.latest();
    migrated = true;
  }
  return db;
}

async function createUser({ email = 'admin@example.com', password = 'password1234', role = 'admin', name = 'Admin' } = {}) {
  const t = now();
  const id = await insertId('users', {
    email, name, role, password_hash: await bcrypt.hash(password, 4), is_active: 1, is_owner: role === 'admin' ? 1 : 0,
    created_at: t, updated_at: t,
  });
  return db('users').where({ id }).first();
}

async function createMailbox(over = {}) {
  const t = now();
  const email = over.email || `sender${Math.floor(Math.random() * 1e6)}@sender.test`;
  const domain = email.split('@')[1];
  await db('domains').insert({ name: domain, created_at: t, updated_at: t }).onConflict('name').ignore();
  const d = await db('domains').where({ name: domain }).first();
  const id = await insertId('mailboxes', {
    domain_id: d.id, email, display_name: 'Sam Sender', provider: 'smtp', smtp_host: '127.0.0.1', smtp_port: 2525,
    smtp_secure: 0, smtp_user: email, smtp_pass_enc: encrypt('secret'), imap_host: '127.0.0.1', imap_port: 1143,
    imap_secure: 0, imap_user: email, imap_pass_enc: encrypt('secret'), status: 'active', daily_limit: 50,
    min_gap_s: 0, max_gap_s: 0, ramp_enabled: 0, created_at: t, updated_at: t, ...over,
  });
  return db('mailboxes').where({ id }).first();
}

async function createLead(over = {}) {
  const t = now();
  const email = over.email || `lead${Math.floor(Math.random() * 1e9)}@acme.test`;
  const id = await insertId('leads', {
    email, email_domain: email.split('@')[1], first_name: 'Jane', last_name: 'Doe', company: 'Acme',
    timezone: 'UTC', created_at: t, updated_at: t, ...over,
    custom_json: over.custom_json ?? js({}), content_json: over.content_json ?? js({}),
  });
  return db('leads').where({ id }).first();
}

/** Log a supertest agent in. Returns the agent. */
async function login(agent, email = 'admin@example.com', password = 'password1234') {
  const page = await agent.get('/login');
  const token = /name="csrf-token" content="([^"]+)"/.exec(page.text)?.[1];
  await agent.post('/login').type('form').send({ email, password, _csrf: token });
  return agent;
}

/** Fetch a CSRF token for an already logged-in agent. */
async function csrf(agent, path = '/account') {
  const page = await agent.get(path);
  return /name="csrf-token" content="([^"]+)"/.exec(page.text)?.[1];
}

module.exports = { db, setupDb, createUser, createMailbox, createLead, login, csrf };
