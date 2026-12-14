'use strict';
const { setupDb, createUser, createMailbox, createLead, login, csrf, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { DateTime } = require('luxon');
const { now } = require('../src/db');
const { decrypt } = require('../src/lib/crypto');
const validation = require('../src/modules/deliverability/validation');
const health = require('../src/modules/deliverability/health');
const blacklist = require('../src/modules/deliverability/blacklist');
const warmup = require('../src/modules/deliverability/warmup');
const placement = require('../src/modules/deliverability/placement');
const svc = require('../src/modules/mailboxes/service');

/** Fake DNS resolver from a record map. Missing names throw ENOTFOUND. */
function fakeResolver({ mx = {}, a = {}, txt = {}, ptr = {}, timeout = [] } = {}) {
  const fail = (name) => {
    const e = new Error(`not found ${name}`);
    e.code = timeout.includes(name) ? 'ETIMEOUT' : 'ENOTFOUND';
    return e;
  };
  const get = (map, name) => {
    if (timeout.includes(name)) return Promise.reject(fail(name));
    return name in map ? Promise.resolve(map[name]) : Promise.reject(fail(name));
  };
  return {
    resolveMx: (n) => get(mx, n),
    resolve4: (n) => get(a, n),
    resolve6: (n) => get({}, n),
    resolveTxt: (n) => get(txt, n),
    resolveCname: (n) => get({}, n),
    reverse: (ip) => get(ptr, ip),
  };
}

test('deliverability module', async (t) => {
  await setupDb();

  await t.test('validation pipeline', async () => {
    const resolver = fakeResolver({
      mx: { 'acme.test': [{ exchange: 'mx.acme.test', priority: 10 }], 'nullmx.test': [{ exchange: '', priority: 0 }] },
      a: { 'aonly.test': ['5.6.7.8'] },
      timeout: ['slow.test'],
    });
    const v = (e, o = {}) => validation.validateEmail(e, { resolver, useCache: false, ...o });
    assert.equal((await v('not-an-email')).status, 'invalid');
    assert.deepEqual(await v('jane@acme.test'), { status: 'valid', reason: 'mx_ok', suggestion: null });
    assert.equal((await v('x@mailinator.com')).reason, 'disposable');
    assert.equal((await v('info@acme.test')).status, 'risky');
    assert.equal((await v('info@acme.test')).reason, 'role_address');
    assert.equal((await v('bob@aonly.test')).status, 'valid');
    assert.equal((await v('bob@nowhere.test')).reason, 'no_mail_server');
    assert.equal((await v('bob@nullmx.test')).reason, 'null_mx');
    assert.equal((await v('bob@slow.test')).status, 'unknown');
    const typo = await v('bob@gmial.com');
    assert.equal(typo.status, 'invalid');
    assert.equal(typo.suggestion, 'bob@gmail.com');
  });

  await t.test('validation caches results and updates leads', async () => {
    const lead = await createLead({ email: 'cached@acme.test' });
    const resolver = fakeResolver({ mx: { 'acme.test': [{ exchange: 'mx.acme.test', priority: 10 }] } });
    await validation.validateEmail('cached@acme.test', { resolver });
    const row = await db('validation_cache').where({ email: 'cached@acme.test' }).first();
    assert.equal(row.status, 'valid');
    const l = await db('leads').where({ id: lead.id }).first();
    assert.equal(l.validation_status, 'valid');
    // Cached: a resolver that fails everything must not be consulted.
    const again = await validation.validateEmail('cached@acme.test', { resolver: fakeResolver() });
    assert.equal(again.status, 'valid');
  });

  await t.test('smtp probe interpretation (injected)', async () => {
    const resolver = fakeResolver({ mx: { 'probe1.test': [{ exchange: 'mx.probe1.test', priority: 1 }], 'probe2.test': [{ exchange: 'mx.probe2.test', priority: 1 }] } });
    const rejectProbe = async (host, rcpts) => ({ results: [{ rcpt: rcpts[0], code: 550 }, { rcpt: rcpts[1], code: 550 }] });
    const catchAll = async (host, rcpts) => ({ results: [{ rcpt: rcpts[0], code: 250 }, { rcpt: rcpts[1], code: 250 }] });
    assert.equal((await validation.validateEmail('a@probe1.test', { resolver, useCache: false, smtpProbe: true, probe: rejectProbe })).reason, 'mailbox_not_found');
    assert.equal((await validation.validateEmail('a@probe2.test', { resolver, useCache: false, smtpProbe: true, probe: catchAll })).reason, 'catch_all');
  });

  await t.test('SPF evaluation, include chain and fix suggestion', async () => {
    const resolver = fakeResolver({
      txt: {
        'out.test': [['v=spf1 ip4:1.2.3.0/24 include:_spf.out.test ~all']],
        '_spf.out.test': [['v=spf1 ip4:9.9.9.9 -all']],
        'dup.test': [['v=spf1 -all'], ['v=spf1 ~all']],
      },
    });
    assert.ok(health.ipInCidr('1.2.3.200', '1.2.3.0', 24));
    assert.ok(!health.ipInCidr('1.2.4.1', '1.2.3.0', 24));
    assert.equal((await health.evaluateSpf('out.test', '1.2.3.4', resolver)).result, 'pass');
    assert.equal((await health.evaluateSpf('out.test', '9.9.9.9', resolver)).result, 'pass');
    assert.equal((await health.evaluateSpf('out.test', '5.5.5.5', resolver)).result, 'softfail');
    const bad = await health.checkSpf('out.test', '5.5.5.5', resolver);
    assert.equal(bad.status, 'fail');
    assert.equal(bad.fix, 'v=spf1 ip4:1.2.3.0/24 include:_spf.out.test ip4:5.5.5.5 ~all');
    assert.equal((await health.checkSpf('out.test', '1.2.3.4', resolver)).status, 'pass');
    assert.equal((await health.checkSpf('dup.test', '1.2.3.4', resolver)).status, 'fail');
    const none = await health.checkSpf('none.test', '1.2.3.4', resolver);
    assert.equal(none.status, 'fail');
    assert.equal(none.fix, 'v=spf1 a mx ip4:1.2.3.4 ~all');
  });

  await t.test('DKIM and DMARC parsing', async () => {
    const key = Buffer.alloc(294, 1).toString('base64');
    const resolver = fakeResolver({
      txt: {
        'x._domainkey.out.test': [[`v=DKIM1; k=rsa; p=${key}`]],
        'x._domainkey.revoked.test': [['v=DKIM1; p=']],
        '_dmarc.out.test': [['v=DMARC1; p=none; rua=mailto:d@out.test']],
        '_dmarc.bad.test': [['v=DMARC1; rua=mailto:x@bad.test']],
      },
    });
    const dk = await health.checkDkim('out.test', 'x', resolver);
    assert.equal(dk.status, 'pass');
    assert.equal(dk.details.bits, 2048);
    assert.equal((await health.checkDkim('revoked.test', 'x', resolver)).status, 'fail');
    assert.equal((await health.checkDkim('missing.test', 'x', resolver)).status, 'fail');
    const dm = await health.checkDmarc('out.test', resolver);
    assert.equal(dm.status, 'pass');
    assert.equal(dm.details.policy, 'none');
    const missing = await health.checkDmarc('missing.test', resolver);
    assert.equal(missing.status, 'fail');
    assert.match(missing.fix, /^v=DMARC1; p=none; rua=mailto:dmarc@missing\.test/);
    assert.equal((await health.checkDmarc('bad.test', resolver)).status, 'fail');
  });

  await t.test('health score factors', () => {
    const pass = { status: 'pass', message: 'ok' };
    const dns = { checks: { spf: pass, dkim: pass, dmarc: pass, mx: pass, ptr: pass, tracking: pass } };
    const clean = { checked_at: now(), results: [{ list: 'spamhaus_zen', listed: false }] };
    const good = health.computeHealthScore({ dns, blacklist: clean, bounce: { sent: 100, bounced: 1 }, unsub: { delivered: 100, unsubscribed: 0 }, warmup: { total: 20, inbox: 20 } });
    assert.equal(good.score, 100);
    const bad = health.computeHealthScore({
      dns: { checks: { ...dns.checks, spf: { status: 'fail', message: 'x' } } },
      blacklist: { results: [{ list: 'spamhaus_zen', listed: true, major: true, name: 'Spamhaus ZEN' }] },
      bounce: { sent: 100, bounced: 10 },
    });
    const f = Object.fromEntries(bad.factors.map((x) => [x.key, x]));
    assert.equal(f.spf.points, 0);
    assert.equal(f.blacklist.points, 0);
    assert.equal(f.bounce.points, 0);
    assert.ok(bad.score < 60);
    assert.equal(health.computeHealthScore({}).factors.find((x) => x.key === 'spf').status, 'unknown');
  });

  await t.test('DNSBL query building and interpretation', async () => {
    const zen = blacklist.DEFAULT_LISTS.find((l) => l.key === 'spamhaus_zen');
    const dbl = blacklist.DEFAULT_LISTS.find((l) => l.key === 'spamhaus_dbl');
    const surbl = blacklist.DEFAULT_LISTS.find((l) => l.key === 'surbl');
    assert.equal(blacklist.queryName('1.2.3.4', zen), '4.3.2.1.zen.spamhaus.org');
    assert.equal(blacklist.queryName('Example.com', dbl), 'example.com.dbl.spamhaus.org');
    assert.equal(blacklist.queryName('not-an-ip', zen), null);
    assert.equal(blacklist.interpretResponse(zen, ['127.0.0.2']).listed, true);
    assert.equal(blacklist.interpretResponse(zen, []).listed, false);
    const refused = blacklist.interpretResponse(zen, ['127.255.255.254']);
    assert.equal(refused.listed, false);
    assert.ok(refused.error);
    assert.ok(blacklist.interpretResponse(surbl, ['127.0.0.1']).error);
    const resolver = fakeResolver({ a: { '4.3.2.1.zen.spamhaus.org': ['127.0.0.4'] } });
    const results = await blacklist.checkTargets([{ target: '1.2.3.4', type: 'ip' }, { target: 'clean.test', type: 'domain' }], { lists: blacklist.DEFAULT_LISTS, resolver });
    assert.equal(results.find((r) => r.list === 'spamhaus_zen').listed, true);
    assert.ok(results.filter((r) => r.target === 'clean.test').every((r) => !r.listed && !r.error));
  });

  await t.test('guard pauses a mailbox with a high bounce rate and notifies admins', async () => {
    const admin = await db('users').where({ email: 'admin@example.com' }).first() || await createUser();
    const mb = await createMailbox({ email: 'bouncy@guard.test', status: 'active' });
    const t0 = now();
    const rows = [];
    for (let i = 0; i < 30; i++) {
      rows.push({ msg_ref: `g${i}x${t0}`, kind: 'campaign', mailbox_id: mb.id, to_email: `r${i}@x.test`, status: 'sent', sent_at: t0 - 3600000,
        bounce_type: i < 3 ? 'hard' : null, bounced_at: i < 3 ? t0 - 1800000 : null, created_at: t0, updated_at: t0 });
    }
    await db('outbound_messages').insert(rows);
    const paused = await health.applyGuards();
    assert.ok(paused >= 1);
    const after = await db('mailboxes').where({ id: mb.id }).first();
    assert.equal(after.status, 'paused');
    assert.match(after.last_error, /bounce rate 10\.0%/);
    const n = await db('notifications').where({ user_id: admin.id, type: 'mailbox_error' }).first();
    assert.ok(n);
  });

  await t.test('warming mailboxes are promoted after their period', async () => {
    const mb = await createMailbox({ email: 'warm@promote.test', status: 'warming', warming_until: now() - 1000 });
    await health.promoteWarming();
    const after = await db('mailboxes').where({ id: mb.id }).first();
    assert.equal(after.status, 'active');
    assert.ok(after.ramp_started_at);
  });

  await t.test('mailbox create encrypts passwords and applies the DirectAdmin preset', async () => {
    const id = await svc.createMailbox({ email: 'Sam@Outreach.test', smtp_password: 's3cret', provider: 'directadmin', form_submitted: '1', same_credentials: 'on', display_name: 'Sam' });
    const mb = await db('mailboxes').where({ id }).first();
    assert.equal(mb.email, 'sam@outreach.test');
    assert.equal(mb.smtp_host, 'mail.outreach.test');
    assert.equal(mb.imap_host, 'mail.outreach.test');
    assert.equal(mb.smtp_port, 465);
    assert.equal(mb.imap_port, 993);
    assert.match(mb.smtp_pass_enc, /^v1:/);
    assert.notEqual(mb.smtp_pass_enc, 's3cret');
    assert.equal(decrypt(mb.smtp_pass_enc), 's3cret');
    assert.equal(decrypt(mb.imap_pass_enc), 's3cret');
    assert.equal(mb.status, 'warming');
    assert.ok(Number(mb.warming_until) > now() + 13 * 86400000);
    const d = await db('domains').where({ id: mb.domain_id }).first();
    assert.equal(d.name, 'outreach.test');
    // Updating without a password keeps the stored one.
    await svc.updateMailboxCredentials(id, { provider: 'directadmin', smtp_password: '', form_submitted: '1', same_credentials: 'on' });
    assert.equal(decrypt((await db('mailboxes').where({ id }).first()).smtp_pass_enc), 's3cret');
    await assert.rejects(() => svc.createMailbox({ email: 'x@ms.test', smtp_password: 'p', provider: 'm365' }), /OAuth2/);
  });

  await t.test('ramp and warm-up math', () => {
    const day = 86400000;
    const t0 = now();
    const base = { warmup_enabled: 1, warmup_daily_target: 15 };
    assert.equal(warmup.warmupQuota({ ...base, warmup_started_at: t0 }, t0), 2);
    assert.equal(warmup.warmupQuota({ ...base, warmup_started_at: t0 - 3 * day }, t0), 8);
    assert.equal(warmup.warmupQuota({ ...base, warmup_started_at: t0 - 30 * day }, t0), 15);
    assert.equal(warmup.warmupQuota({ ...base, warmup_enabled: 0 }, t0), 0);
    const mb = { status: 'active', daily_limit: 40, ramp_enabled: 1, ramp_start: 5, ramp_step: 2, ramp_started_at: t0 - 4 * day };
    assert.equal(svc.effectiveDailyLimit(mb, t0), 13);
    assert.equal(svc.effectiveDailyLimit({ ...mb, ramp_started_at: t0 - 100 * day }, t0), 40);
    assert.equal(svc.effectiveDailyLimit({ ...mb, status: 'warming' }, t0), 0);
    assert.equal(svc.effectiveDailyLimit({ ...mb, ramp_enabled: 0 }, t0), 40);
    const tue10 = DateTime.fromISO('2026-12-15T10:00', { zone: 'UTC' }).toMillis();
    const tue03 = DateTime.fromISO('2026-12-15T03:00', { zone: 'UTC' }).toMillis();
    assert.equal(warmup.shouldSendNow(3, tue10, 'UTC', () => 0), true);
    assert.equal(warmup.shouldSendNow(3, tue03, 'UTC', () => 0), false);
    assert.equal(warmup.shouldSendNow(0, tue10, 'UTC', () => 0), false);
  });

  await t.test('placement header parsing', () => {
    const headers = 'Received: from mail.out.test (mail.out.test. [203.0.113.9])\r\n by mx.google.com\r\nAuthentication-Results: mx.google.com; dkim=pass header.i=@out.test; spf=pass smtp.mailfrom=out.test; dmarc=pass (p=NONE)\r\n';
    assert.deepEqual(placement.parseAuthResults(headers), { spf: 'pass', dkim: 'pass', dmarc: 'pass' });
    assert.equal(placement.senderIpFromReceived(headers), '203.0.113.9');
    assert.equal(placement.senderIpFromReceived('Received: from x ([10.0.0.1])'), null);
  });

  await t.test('pages render and access control', async () => {
    const { createApp } = require('../src/web/app');
    const app = createApp();
    if (!(await db('users').where({ email: 'admin@example.com' }).first())) await createUser();
    const agent = await login(request.agent(app));
    const mb = await db('mailboxes').where({ email: 'sam@outreach.test' }).first();
    const pages = [
      '/mailboxes', '/mailboxes/new', '/mailboxes/bulk', `/mailboxes/${mb.id}`, `/mailboxes/${mb.id}?tab=settings`,
      `/mailboxes/${mb.id}?tab=connection`, `/mailboxes/${mb.id}?tab=access`, '/deliverability', `/deliverability/domains/${mb.domain_id}`,
      '/deliverability/blacklists', '/deliverability/warmup', '/deliverability/seeds', '/deliverability/placement', '/deliverability/validate',
    ];
    for (const p of pages) {
      const r = await agent.get(p);
      assert.equal(r.status, 200, `${p} -> ${r.status}\n${r.text.slice(0, 500)}`);
    }

    // settings form: hidden "0" + checkbox "1" arrays resolve to enabled
    const token = await csrf(agent, `/mailboxes/${mb.id}?tab=settings`);
    const save = await agent.post(`/mailboxes/${mb.id}/settings`).type('form')
      .send(`_csrf=${encodeURIComponent(token)}&display_name=Sam+C&daily_limit=40&min_gap_s=60&max_gap_s=120&weight=2&warmup_enabled=0&warmup_enabled=1&ramp_enabled=0&save_to_sent=0&warmup_daily_target=20&ramp_start=5&ramp_step=2`);
    assert.equal(save.status, 302);
    const saved = await db('mailboxes').where({ id: mb.id }).first();
    assert.equal(saved.warmup_enabled, 1);
    assert.equal(saved.ramp_enabled, 0);
    assert.equal(saved.daily_limit, 40);
    assert.ok(saved.warmup_started_at);

    // validation tool (no DNS needed for syntax/disposable)
    const vt = await agent.post('/deliverability/validate').type('form').send({ _csrf: token, emails: 'bad-address\nx@mailinator.com' });
    assert.equal(vt.status, 200);
    assert.match(vt.text, /Disposable/);

    // members only see assigned mailboxes
    await createUser({ email: 'member@example.com', role: 'member', name: 'Mem' });
    const member = await db('users').where({ email: 'member@example.com' }).first();
    const mine = await createMailbox({ email: 'mine@member.test' });
    const other = await createMailbox({ email: 'other@member.test' });
    await db('mailbox_users').insert({ mailbox_id: mine.id, user_id: member.id });
    const magent = await login(request.agent(app), 'member@example.com');
    const list = await magent.get('/mailboxes');
    assert.equal(list.status, 200);
    assert.match(list.text, /mine@member\.test/);
    assert.doesNotMatch(list.text, /other@member\.test/);
    assert.equal((await magent.get(`/mailboxes/${other.id}`)).status, 404);
    assert.equal((await magent.get('/mailboxes/new')).status, 403);
  });

  await db.destroy();
});
