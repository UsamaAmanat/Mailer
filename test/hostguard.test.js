'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { hostRole, PUBLIC_PATH_RE } = require('../src/web/app');

const prod = { appHostname: 'app.techviq.com', isProd: true };

test('production: only the APP_URL host serves the app', () => {
  assert.equal(hostRole('app.techviq.com', prod), 'app');
  assert.equal(hostRole('APP.TECHVIQ.COM', prod), 'app');
  // registered or not, every other hostname is tracking-only (no login page)
  assert.equal(hostRole('track.connect.techviq.com', prod), 'tracking');
  assert.equal(hostRole('track.techviqhq.com', prod), 'tracking');
  assert.equal(hostRole('104.152.168.13', prod), 'tracking');
});

test('development: localhost and unregistered hosts serve the app', () => {
  const dev = { appHostname: 'localhost', isProd: false, trackingHosts: new Set(['track.example.test']) };
  assert.equal(hostRole('localhost', dev), 'app');
  assert.equal(hostRole('127.0.0.1', dev), 'app');
  assert.equal(hostRole('something.else', dev), 'app');
  assert.equal(hostRole('track.example.test', dev), 'tracking');
});

test('every response tells search engines not to index; robots.txt is served', async () => {
  const http = require('node:http');
  const { createApp } = require('../src/web/app');
  const server = http.createServer(createApp()).listen(0);
  try {
    const { port } = server.address();
    for (const p of ['/login', '/robots.txt', '/healthz']) {
      const res = await fetch(`http://localhost:${port}${p}`, { redirect: 'manual' });
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive', p);
      if (p === '/robots.txt') assert.match(await res.text(), /Disallow: \/c\//);
    }
  } finally {
    server.close();
  }
});

test('tracking hosts may only serve public paths', () => {
  for (const p of ['/o/abc.gif', '/c/abc', '/u/abc', '/.well-known/mailer-verify', '/healthz']) assert.ok(PUBLIC_PATH_RE.test(p), p);
  for (const p of ['/', '/login', '/campaigns', '/setup', '/internal/tick/send']) assert.ok(!PUBLIC_PATH_RE.test(p), p);
});
