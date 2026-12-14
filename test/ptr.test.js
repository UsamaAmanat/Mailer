'use strict';
require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPtr } = require('../src/modules/deliverability/health');

const notFound = () => { const e = new Error('not found'); e.code = 'ENOTFOUND'; throw e; };
const IP = '104.152.168.13';

// Shared hosts often answer PTR locally with a short name from /etc/hosts.
const local = { reverse: async () => ['server13'], resolve4: async () => notFound() };
const publicDns = {
  reverse: async () => ['server13.hostwhitelabel.com'],
  resolve4: async (n) => (n === 'server13.hostwhitelabel.com' ? [IP] : notFound()),
};

test('short local PTR name is re-checked against public DNS', async () => {
  const r = await checkPtr(IP, local, publicDns);
  assert.equal(r.status, 'pass');
  assert.equal(r.hostname, 'server13.hostwhitelabel.com');
});

test('without a public resolver the short name is still reported as a warning', async () => {
  const r = await checkPtr(IP, local);
  assert.equal(r.status, 'warn');
});

test('fully qualified names are preferred when both are returned', async () => {
  const both = { reverse: async () => ['server13', 'server13.hostwhitelabel.com'], resolve4: publicDns.resolve4 };
  const r = await checkPtr(IP, both);
  assert.equal(r.status, 'pass');
  assert.equal(r.hostname, 'server13.hostwhitelabel.com');
});

test('a missing PTR everywhere is a failure', async () => {
  const none = { reverse: async () => notFound(), resolve4: async () => notFound() };
  const r = await checkPtr(IP, none, none);
  assert.equal(r.status, 'fail');
});
