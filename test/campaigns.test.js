'use strict';
const { setupDb, createUser, createMailbox, createLead, login, csrf, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/web/app');
const { js } = require('../src/db');
const seq = require('../src/modules/campaigns/sequence');
const svc = require('../src/modules/campaigns/service');

async function steps(campaignId) {
  return (await seq.emailSteps(campaignId)).map((s) => ({ id: Number(s.node.id), step: s.cfg.step_number }));
}

test('campaigns module', async (t) => {
  await setupDb();
  const app = createApp();
  const admin = await createUser({ email: 'admin@example.com', role: 'admin' });
  await createUser({ email: 'member@example.com', role: 'member' });
  await createUser({ email: 'viewer@example.com', role: 'viewer' });
  const agent = await login(request.agent(app));
  const token = await csrf(agent);
  let campaignId;

  await t.test('create campaign makes a draft with a root email step', async () => {
    const res = await agent.post('/campaigns').type('form').send({ _csrf: token, name: 'Q1 Outreach', description: 'test' });
    assert.equal(res.status, 302);
    campaignId = Number(/\/campaigns\/(\d+)\/sequence/.exec(res.headers.location)[1]);
    const c = await db('campaigns').where({ id: campaignId }).first();
    assert.equal(c.status, 'draft');
    assert.equal(Number(c.owner_user_id), Number(admin.id));
    const nodes = await seq.loadNodes(campaignId);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].type, 'email');
    assert.equal(Number(nodes[0].is_root), 1);
    assert.equal((await db('step_variants').where({ node_id: nodes[0].id })).length, 1);
  });

  await t.test('builder inserts keep step numbers ordered (yes before no) and graph acyclic', async () => {
    const [root] = await seq.loadNodes(campaignId);
    const post = (body) => agent.post(`/campaigns/${campaignId}/nodes`).type('form').send({ _csrf: token, ...body });
    assert.equal((await post({ type: 'wait', slot: 'next', parent_id: root.id })).status, 302);
    let nodes = await seq.loadNodes(campaignId);
    const wait = nodes.find((n) => n.type === 'wait');
    await post({ type: 'email', slot: 'next', parent_id: wait.id });
    nodes = await seq.loadNodes(campaignId);
    const email2 = nodes.find((n) => n.type === 'email' && Number(n.id) !== Number(root.id));
    await post({ type: 'condition', slot: 'next', parent_id: email2.id });
    nodes = await seq.loadNodes(campaignId);
    const cond = nodes.find((n) => n.type === 'condition');
    await post({ type: 'email', slot: 'no', parent_id: cond.id });
    await post({ type: 'email', slot: 'yes', parent_id: cond.id });
    nodes = await seq.loadNodes(campaignId);
    const condNow = nodes.find((n) => n.type === 'condition');
    const s = await steps(campaignId);
    assert.deepEqual(s.map((x) => x.step), [1, 2, 3, 4]);
    assert.equal(s[2].id, Number(condNow.yes_node_id), 'yes-branch email is step 3');
    assert.equal(s[3].id, Number(condNow.no_node_id), 'no-branch email is step 4');
    assert.ok(seq.isAcyclic(nodes));
    // action + end on the yes path, then the builder renders every node type
    await post({ type: 'action', slot: 'next', parent_id: condNow.yes_node_id });
    const action = (await seq.loadNodes(campaignId)).find((n) => n.type === 'action');
    assert.equal((await post({ type: 'end', slot: 'next', parent_id: action.id })).status, 302);
    const saveCond = await agent.post(`/campaigns/${campaignId}/nodes/${condNow.id}`).set('HX-Request', 'true').type('form')
      .send({ _csrf: token, kind: 'clicked', ref_node_id: s[0].id, url_contains: 'pricing', window_amount: 3, window_unit: 'days', mode: 'end' });
    assert.equal(saveCond.status, 200);
    assert.match(saveCond.text, /Clicked a link containing “pricing”/);
    const page = await agent.get(`/campaigns/${campaignId}/sequence`);
    assert.equal(page.status, 200);
    for (const word of ['Condition', 'Action', 'End', 'Wait', 'Email · Step 4']) assert.match(page.text, new RegExp(word));
    const endNode = (await seq.loadNodes(campaignId)).find((n) => n.type === 'end');
    await agent.post(`/campaigns/${campaignId}/nodes/${endNode.id}/delete`).type('form').send({ _csrf: token });
    await agent.post(`/campaigns/${campaignId}/nodes/${action.id}/delete`).type('form').send({ _csrf: token });
    assert.equal(Number((await db('sequence_nodes').where({ id: condNow.yes_node_id }).first()).next_node_id || 0), 0);
    // end only allowed on an empty slot
    const bad = await post({ type: 'end', slot: 'next', parent_id: root.id });
    assert.equal(bad.status, 422);
    // insert a new first email at root -> everything shifts
    await post({ type: 'email', slot: 'root' });
    const s2 = await steps(campaignId);
    assert.deepEqual(s2.map((x) => x.step), [1, 2, 3, 4, 5]);
    assert.equal(s2[1].id, Number(root.id));
    const roots = (await seq.loadNodes(campaignId)).filter((n) => Number(n.is_root) === 1);
    assert.equal(roots.length, 1);
  });

  await t.test('deleting a condition keeps one branch, renumbers and moves leads', async () => {
    const nodes = await seq.loadNodes(campaignId);
    const cond = nodes.find((n) => n.type === 'condition');
    const yesEmail = Number(cond.yes_node_id);
    const noEmail = Number(cond.no_node_id);
    const lead = await createLead({ email: 'onbranch@acme.test' });
    await db('campaign_leads').insert({ campaign_id: campaignId, lead_id: lead.id, status: 'waiting', current_node_id: yesEmail, next_run_at: Date.now() + 99999, created_at: 1, updated_at: 1 });
    const res = await agent.post(`/campaigns/${campaignId}/nodes/${cond.id}/delete`).type('form').send({ _csrf: token, keep: 'no' });
    assert.equal(res.status, 302);
    const after = await seq.loadNodes(campaignId);
    assert.ok(!after.some((n) => Number(n.id) === Number(cond.id) || Number(n.id) === yesEmail));
    assert.ok(after.some((n) => Number(n.id) === noEmail));
    assert.deepEqual((await steps(campaignId)).map((x) => x.step), [1, 2, 3, 4]);
    assert.ok(seq.isAcyclic(after));
    const cl = await db('campaign_leads').where({ lead_id: lead.id }).first();
    assert.equal(Number(cl.current_node_id), noEmail);
    assert.equal(cl.status, 'active');
    await db('campaign_leads').where({ id: cl.id }).del();
  });

  await t.test('variant add/save/delete via htmx returns the card partial', async () => {
    const [first] = (await seq.emailSteps(campaignId));
    const nodeId = first.node.id;
    const add = await agent.post(`/campaigns/${campaignId}/nodes/${nodeId}/variants`).set('HX-Request', 'true').type('form').send({ _csrf: token });
    assert.equal(add.status, 200);
    assert.match(add.text, new RegExp(`id="node-${nodeId}"`));
    assert.match(add.headers['hx-trigger'], /Variant added/);
    const variants = await db('step_variants').where({ node_id: nodeId }).orderBy('label');
    assert.deepEqual(variants.map((v) => v.label), ['A', 'B']);
    const save = await agent.post(`/campaigns/${campaignId}/variants/${variants[0].id}`).set('HX-Request', 'true').type('form')
      .send({ _csrf: token, subject: 'Hi {{first_name}}', body: 'Hello {{first_name}}\n\n{{unsubscribe_link}}', weight: 2, is_active: 'on' });
    assert.equal(save.status, 200);
    const v = await db('step_variants').where({ id: variants[0].id }).first();
    assert.equal(v.subject, 'Hi {{first_name}}');
    assert.equal(v.weight, 2);
    const del = await agent.post(`/campaigns/${campaignId}/variants/${variants[1].id}/delete`).set('HX-Request', 'true').type('form').send({ _csrf: token });
    assert.equal(del.status, 200);
    const lastDel = await agent.post(`/campaigns/${campaignId}/variants/${variants[0].id}/delete`).set('HX-Request', 'true').type('form').send({ _csrf: token });
    assert.equal(lastDel.status, 422, 'cannot delete the last variant');
  });

  await t.test('settings and schedule save', async () => {
    const res = await agent.post(`/campaigns/${campaignId}/settings`).type('form').send({
      _csrf: token, name: 'Q1 Outreach v2', stop_on_reply: 'on', ooo_action: 'stop', track_clicks: 'on', bcc: 'CRM@Example.com', ab_enabled: 'on', ab_min_sample: '50', ab_max_sample: '20',
    });
    assert.equal(res.status, 302);
    const c = await db('campaigns').where({ id: campaignId }).first();
    const s = JSON.parse(c.settings_json);
    assert.equal(c.name, 'Q1 Outreach v2');
    assert.equal(s.ooo_action, 'stop');
    assert.equal(s.track_clicks, true);
    assert.equal(s.track_opens, false);
    assert.equal(s.bcc, 'crm@example.com');
    assert.equal(s.ab_auto_winner.max_sample, 50);
    const sch = await agent.post(`/campaigns/${campaignId}/schedule`).type('form').send({
      _csrf: token, timezone_mode: 'lead', timezone: 'Europe/London', days: ['1', '2', '3'], window_start: ['08:30', '13:30'], window_end: ['11:30', '16:30'],
      blackout_dates: '2026-12-25, bad', start_jitter_min: '30', daily_new_leads: '40',
    });
    assert.equal(sch.status, 302);
    const s2 = JSON.parse((await db('campaigns').where({ id: campaignId }).first()).settings_json);
    assert.deepEqual(s2.schedule.days, [1, 2, 3]);
    assert.equal(s2.schedule.windows.length, 2);
    assert.deepEqual(s2.schedule.blackout_dates, ['2026-12-25']);
    assert.equal(s2.daily_new_leads, 40);
    const badTz = await agent.post(`/campaigns/${campaignId}/schedule`).type('form').send({ _csrf: token, timezone: 'Mars/Base', days: '1', window_start: '09:00', window_end: '17:00' });
    assert.equal(badTz.status, 422);
  });

  await t.test('enroll leads by pasted emails, skipping suppressed', async () => {
    await createLead({ email: 'a@lead.test', first_name: 'Ann' });
    await createLead({ email: 'b@lead.test', first_name: '' });
    await createLead({ email: 'c@lead.test' });
    await db('suppressions').insert({ value: 'c@lead.test', type: 'email', reason: 'manual', created_at: 1 });
    const res = await agent.post(`/campaigns/${campaignId}/leads/add`).type('form').send({ _csrf: token, mode: 'emails', value: 'a@lead.test, B@lead.test\nc@lead.test', skip_other_present: '1', skip_other: 'on' });
    assert.equal(res.status, 302);
    const rows = await db('campaign_leads').where({ campaign_id: campaignId });
    assert.equal(rows.length, 2);
    const page = await agent.get(`/campaigns/${campaignId}/leads`);
    assert.equal(page.status, 200);
    assert.match(page.text, /a@lead\.test/);
  });

  await t.test('lead actions: pause, resume, restart, remove', async () => {
    const rows = await db('campaign_leads').where({ campaign_id: campaignId }).orderBy('id');
    const act = (action, extra = {}) => agent.post(`/campaigns/${campaignId}/leads/action`).type('form').send({ _csrf: token, action, ids: rows.map((r) => r.id), ...extra });
    await act('pause');
    assert.ok((await db('campaign_leads').where({ campaign_id: campaignId })).every((r) => r.status === 'paused_manual'));
    await act('resume');
    assert.ok((await db('campaign_leads').where({ campaign_id: campaignId })).every((r) => ['pending', 'active'].includes(r.status)));
    await act('restart', { step: 2 });
    const step2 = (await steps(campaignId))[1].id;
    assert.ok((await db('campaign_leads').where({ campaign_id: campaignId })).every((r) => Number(r.current_node_id) === step2));
  });

  await t.test('launch checklist blocks without mailbox; launches when fixed', async () => {
    let check = await svc.launchChecklist(campaignId);
    assert.ok(check.errors > 0);
    assert.ok(check.items.some((i) => i.level === 'error' && /mailbox/i.test(i.title)));
    const blocked = await agent.post(`/campaigns/${campaignId}/launch`).type('form').send({ _csrf: token, acknowledge: 'on' });
    assert.equal(blocked.status, 302);
    assert.match(blocked.headers.location, /\/launch$/);
    assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, 'draft');

    const mb = await createMailbox({ email: 'sam@sender.test' });
    await agent.post(`/campaigns/${campaignId}/mailboxes`).type('form').send({ _csrf: token, mailbox_ids: [mb.id] });
    for (const { node, cfg } of await seq.emailSteps(campaignId)) {
      await db('step_variants').where({ node_id: node.id }).update({ subject: cfg.step_number === 1 ? 'Hi {{first_name}}' : 'Follow up', body: 'Hello {{first_name}}. Reply "no" and I will not follow up.' });
    }
    check = await svc.launchChecklist(campaignId);
    assert.equal(check.errors, 0, JSON.stringify(check.items.filter((i) => i.level === 'error')));
    assert.ok(check.items.some((i) => i.level === 'warning' && /missing variables/i.test(i.title)), 'lead b has no first_name');
    const noAck = await agent.post(`/campaigns/${campaignId}/launch`).type('form').send({ _csrf: token });
    assert.match(noAck.headers.location, /\/launch$/);
    const ok = await agent.post(`/campaigns/${campaignId}/launch`).type('form').send({ _csrf: token, acknowledge: 'on' });
    assert.equal(ok.headers.location, `/campaigns/${campaignId}`);
    const c = await db('campaigns').where({ id: campaignId }).first();
    assert.equal(c.status, 'active');
    assert.ok(c.launched_at);
    await agent.post(`/campaigns/${campaignId}/pause`).type('form').send({ _csrf: token });
    assert.equal((await db('campaigns').where({ id: campaignId }).first()).status, 'paused');
  });

  await t.test('preview partial and sandboxed frame render', async () => {
    const [first] = await seq.emailSteps(campaignId);
    const lead = await db('leads').where({ email: 'a@lead.test' }).first();
    const p = await agent.get(`/campaigns/${campaignId}/preview?node=${first.node.id}&lead=${lead.id}`).set('HX-Request', 'true');
    assert.equal(p.status, 200);
    assert.match(p.text, /Hi Ann/);
    const f = await agent.get(`/campaigns/${campaignId}/preview/frame?node=${first.node.id}&lead=${lead.id}`);
    assert.equal(f.status, 200);
    assert.match(f.headers['content-security-policy'], /sandbox/);
    assert.match(f.text, /Hello Ann/);
    const ts = await agent.post(`/campaigns/${campaignId}/test-send`).set('HX-Request', 'true').type('form').send({ _csrf: token, node: first.node.id, to: 'me@example.com' });
    assert.equal(ts.status, 200);
    assert.match(ts.text, /alert/);
  });

  await t.test('all campaign pages render', async () => {
    for (const path of ['/campaigns', '/campaigns?status=all', '/campaigns/new', `/campaigns/${campaignId}`, `/campaigns/${campaignId}/sequence`,
      `/campaigns/${campaignId}/leads`, `/campaigns/${campaignId}/schedule`, `/campaigns/${campaignId}/mailboxes`,
      `/campaigns/${campaignId}/settings`, `/campaigns/${campaignId}/launch`]) {
      const res = await agent.get(path);
      assert.equal(res.status, 200, `${path} -> ${res.status}`);
    }
  });

  await t.test('duplicate copies the sequence; delete removes the campaign', async () => {
    const res = await agent.post(`/campaigns/${campaignId}/duplicate`).type('form').send({ _csrf: token });
    const copyId = Number(/\/campaigns\/(\d+)\//.exec(res.headers.location)[1]);
    const a = await seq.loadNodes(campaignId);
    const b = await seq.loadNodes(copyId);
    assert.equal(a.length, b.length);
    assert.ok(seq.isAcyclic(b));
    assert.deepEqual((await steps(copyId)).map((x) => x.step), (await steps(campaignId)).map((x) => x.step));
    assert.equal((await db('campaign_leads').where({ campaign_id: copyId })).length, 0);
    const wrong = await agent.post(`/campaigns/${copyId}/delete`).type('form').send({ _csrf: token, confirm_name: 'nope' });
    assert.equal(wrong.status, 422);
    const copy = await db('campaigns').where({ id: copyId }).first();
    const del = await agent.post(`/campaigns/${copyId}/delete`).type('form').send({ _csrf: token, confirm_name: copy.name, mode: 'all' });
    assert.equal(del.status, 302);
    assert.equal(await db('campaigns').where({ id: copyId }).first(), undefined);
    assert.equal((await db('sequence_nodes').where({ campaign_id: copyId })).length, 0);
  });

  await t.test('permissions: member cannot see others, viewer is read-only', async () => {
    const member = await login(request.agent(app), 'member@example.com');
    assert.equal((await member.get(`/campaigns/${campaignId}`)).status, 404);
    const viewer = await login(request.agent(app), 'viewer@example.com');
    const vpage = await viewer.get(`/campaigns/${campaignId}/sequence`);
    assert.equal(vpage.status, 200);
    assert.doesNotMatch(vpage.text, /Add step/);
    const vt = await csrf(viewer);
    const post = await viewer.post(`/campaigns/${campaignId}/settings`).type('form').send({ _csrf: vt, name: 'hack' });
    assert.equal(post.status, 403);
    const mt = await csrf(member);
    const mine = await member.post('/campaigns').type('form').send({ _csrf: mt, name: 'Member campaign' });
    assert.equal(mine.status, 302);
    const list = await member.get('/campaigns?status=all');
    assert.match(list.text, /Member campaign/);
    assert.doesNotMatch(list.text, /Q1 Outreach v2/);
  });

  await t.test('templates library CRUD', async () => {
    const res = await agent.post('/templates').type('form').send({ _csrf: token, name: 'Intro', kind: 'email', subject: 'Hello', body: 'Hi {{first_name}} click here', body_format: 'text', is_shared: 'on' });
    assert.equal(res.status, 302);
    const tpl = await db('templates').where({ name: 'Intro' }).first();
    assert.equal(tpl.is_shared, 1);
    for (const p of ['/templates', '/templates?kind=snippet', '/templates/new', `/templates/${tpl.id}`]) {
      assert.equal((await agent.get(p)).status, 200, p);
    }
    const edit = await agent.get(`/templates/${tpl.id}`);
    assert.match(edit.text, /Spam-trigger/);
    await agent.post(`/templates/${tpl.id}`).type('form').send({ _csrf: token, name: 'Intro 2', kind: 'snippet', body: 'x', body_format: 'text' });
    assert.equal((await db('templates').where({ id: tpl.id }).first()).kind, 'snippet');
    await agent.post(`/templates/${tpl.id}/delete`).type('form').send({ _csrf: token });
    assert.equal(await db('templates').where({ id: tpl.id }).first(), undefined);
  });

  await db.destroy();
});

test('content checks and A/B significance', () => {
  const { checkContent } = require('../src/modules/campaigns/checks');
  const { twoProportionP, abVerdict } = require('../src/modules/campaigns/stats');
  const c = checkContent({ subject: 'FREE GIFT INSIDE', body: 'Act now! https://bit.ly/x https://a.com https://b.com https://c.com https://d.com {a|b', requireOptOut: true });
  assert.ok(c.errors.length >= 1);
  assert.ok(c.warnings.some((w) => /Spam-trigger/.test(w)));
  assert.ok(c.warnings.some((w) => /links/.test(w)));
  assert.ok(c.warnings.some((w) => /shortener/i.test(w)));
  assert.ok(c.warnings.some((w) => /opt-out/.test(w)));
  assert.ok(twoProportionP(30, 200, 10, 200) < 0.01);
  assert.ok(twoProportionP(10, 100, 11, 100) > 0.5);
  const v = abVerdict([{ id: 1 }, { id: 2 }], { 1: { delivered: 200, replies: 30 }, 2: { delivered: 200, replies: 10 } });
  assert.equal(v.leaderId, 1);
  assert.equal(v.significant, true);
  assert.ok(js);
});
