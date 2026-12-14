'use strict';
const { setupDb, createUser, login, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/web/app');

test('auth flow and core pages render', async (t) => {
  await setupDb();
  const app = createApp();

  await t.test('redirects to setup when no users exist', async () => {
    const res = await request(app).get('/login');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/setup');
  });

  await t.test('setup creates the owner and logs in', async () => {
    const agent = request.agent(app);
    const page = await agent.get('/setup');
    assert.equal(page.status, 200);
    const token = /name="csrf-token" content="([^"]+)"/.exec(page.text)[1];
    const res = await agent.post('/setup').type('form').send({ _csrf: token, name: 'Owner', email: 'owner@example.com', password: 'longpassword1', timezone: 'UTC' });
    assert.equal(res.status, 302);
    const u = await db('users').where({ email: 'owner@example.com' }).first();
    assert.equal(u.role, 'admin');
    const acct = await agent.get('/account');
    assert.equal(acct.status, 200);
    assert.match(acct.text, /Account &amp; security/);
  });

  await t.test('login rejects bad password and accepts good one', async () => {
    await createUser({ email: 'member@example.com', role: 'member' });
    const agent = request.agent(app);
    const page = await agent.get('/login');
    const token = /name="csrf-token" content="([^"]+)"/.exec(page.text)[1];
    const bad = await agent.post('/login').type('form').send({ _csrf: token, email: 'member@example.com', password: 'nope' });
    assert.equal(bad.status, 401);
    await login(agent, 'member@example.com');
    const home = await agent.get('/account');
    assert.equal(home.status, 200);
  });

  await t.test('POST without csrf token is rejected', async () => {
    const res = await request(app).post('/login').type('form').send({ email: 'x@y.z', password: 'x' });
    assert.equal(res.status, 403);
  });

  await t.test('unauthenticated pages redirect to login', async () => {
    const res = await request(app).get('/campaigns');
    assert.equal(res.status, 302);
    assert.match(res.headers.location, /^\/login/);
  });

  await t.test('healthz and security headers', async () => {
    const res = await request(app).get('/healthz');
    assert.equal(res.status, 200);
    assert.ok(res.headers['content-security-policy']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  await db.destroy();
});
