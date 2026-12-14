'use strict';
const { setupDb, createUser, createLead, login, csrf, db } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const ExcelJS = require('exceljs');
const { now, j, js, insertId } = require('../src/db');
const parse = require('../src/modules/leads/parse');
const mapping = require('../src/modules/leads/mapping');
const importer = require('../src/modules/leads/importer');
const { addSuppression } = require('../src/services/suppression');
const { createApp } = require('../src/web/app');

const FIXTURE = path.join(__dirname, 'fixtures', 'imports', 'semicolon_bom.csv');
const tmpFiles = [];

function tmpCopy(src, ext = '.csv') {
  const p = path.join(os.tmpdir(), `mailer-test-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  fs.copyFileSync(src, p);
  tmpFiles.push(p);
  return p;
}

function tmpWrite(content, ext = '.csv') {
  const p = path.join(os.tmpdir(), `mailer-test-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  fs.writeFileSync(p, content);
  tmpFiles.push(p);
  return p;
}

async function createCampaign(ownerId, name = 'Test campaign') {
  const t = now();
  return insertId('campaigns', { owner_user_id: ownerId, name, status: 'active', settings_json: js({ skip_if_in_other_campaign: true }), created_at: t, updated_at: t });
}

async function makeImport(userId, file, { map, options = {}, campaignId = null, listTag = null } = {}) {
  const parsed = parse.parseCsvFile(file);
  const id = await importer.createImport({ userId, sourceType: 'csv', sourceName: path.basename(file), filePath: file, parsed, options });
  await db('imports').where({ id }).update({
    mapping_json: js(map || mapping.autoMap(parsed.headers)), options_json: js(options), campaign_id: campaignId, list_tag: listTag,
  });
  return id;
}

test('leads module', async (t) => {
  await setupDb();
  const admin = await createUser({ email: 'admin@example.com' });

  await t.test('CSV parse: BOM, semicolons, quoted multiline', () => {
    const { headers, rows } = parse.parseCsvFile(FIXTURE);
    assert.equal(headers[0], 'E-mail');
    assert.equal(headers.length, 9);
    assert.equal(rows.length, 6);
    assert.equal(rows[0][7], 'Hi {{first_name}},\nline two of body');
    assert.equal(parse.detectDelimiter('a\tb\tc\n1\t2\t3'), '\t');
    assert.equal(parse.detectDelimiter('"a,b";c;d'), ';');
  });

  await t.test('auto-mapping recognises common headers, content and overrides', () => {
    const m = mapping.autoMap(['E-mail', 'First Name', 'Company Name', 'Job Title', 'Time Zone', 'Icebreaker', 'step1_subject', 'Step 2 Body', 'Pain Point', 'Email Address']);
    assert.deepEqual(m.map((x) => x.dest), [
      'std:email', 'std:first_name', 'std:company', 'std:title', 'std:timezone', 'content:icebreaker',
      'step:1:subject', 'step:2:body', 'custom:pain_point', 'custom:email_address',
    ]);
    const { errors } = mapping.mappingFromForm({ dest_0: 'ignore' }, ['A']);
    assert.ok(errors.some((e) => /Email/.test(e)));
  });

  await t.test('import stores fields, content and overrides; reports invalid/duplicate/suppressed; enrolls', async () => {
    await addSuppression('spam.test', 'manual');
    const campaignId = await createCampaign(admin.id);
    const file = tmpCopy(FIXTURE);
    const id = await makeImport(admin.id, file, { options: { existing: 'update', skip_other: true }, campaignId, listTag: 'q1' });
    const r = await importer.startImport(id);
    assert.equal(r.done, true);
    const imp = await db('imports').where({ id }).first();
    assert.equal(imp.status, 'done');
    const totals = j(imp.totals_json);
    assert.equal(totals.imported, 2);
    assert.equal(totals.invalid, 2);
    assert.equal(totals.duplicates, 1);
    assert.equal(totals.suppressed, 1);
    assert.equal(totals.enrolled, 2);
    assert.ok(!fs.existsSync(file), 'source file deleted after processing');
    assert.ok(imp.error_report_path && fs.existsSync(imp.error_report_path));
    const report = fs.readFileSync(imp.error_report_path, 'utf8');
    assert.match(report, /Invalid email address/);
    assert.match(report, /Duplicate in file/);
    assert.match(report, /Suppressed/);

    const jane = await db('leads').where({ email: 'jane@acme.test' }).first();
    assert.equal(jane.first_name, 'Jane');
    assert.equal(jane.title, 'CTO');
    assert.equal(jane.timezone, 'Europe/Berlin');
    assert.equal(jane.timezone_source, 'country');
    const content = j(jane.content_json);
    assert.equal(content.icebreaker, '{Loved|Enjoyed} your post');
    assert.equal(content.__step1_subject, 'Quick idea for {{company}}');
    assert.equal(content.__step2_body, 'Hi {{first_name}},\nline two of body');
    assert.equal(j(jane.custom_json).pain_point, 'manual work');
    assert.ok(await db('lead_fields').where({ key: 'icebreaker', kind: 'content' }).first());
    assert.ok(await db('lead_fields').where({ key: 'pain_point', kind: 'custom' }).first());
    assert.equal(await db('lead_tags').where({ tag: 'q1' }).count({ n: '*' }).first().then((x) => Number(x.n)), 2);
    assert.equal(await db('campaign_leads').where({ campaign_id: campaignId }).count({ n: '*' }).first().then((x) => Number(x.n)), 2);
    assert.equal(await db('leads').where({ email: 'blocked@spam.test' }).first(), undefined);
    fs.unlinkSync(imp.error_report_path);
  });

  await t.test('existing leads: update vs skip', async () => {
    const csv = 'email,first_name,company\njane@acme.test,Janet,NewCo\n';
    const skipId = await makeImport(admin.id, tmpWrite(csv), { options: { existing: 'skip' } });
    await importer.startImport(skipId);
    let jane = await db('leads').where({ email: 'jane@acme.test' }).first();
    assert.equal(jane.first_name, 'Jane');
    assert.equal(j((await db('imports').where({ id: skipId }).first()).totals_json).skipped_existing, 1);

    const updId = await makeImport(admin.id, tmpWrite(csv), { options: { existing: 'update' } });
    await importer.startImport(updId);
    jane = await db('leads').where({ email: 'jane@acme.test' }).first();
    assert.equal(jane.first_name, 'Janet');
    assert.equal(jane.company, 'NewCo');
    assert.equal(j(jane.content_json).icebreaker, '{Loved|Enjoyed} your post', 'unmapped content is preserved');
  });

  await t.test('xlsx parsing', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Leads');
    ws.addRow(['Email', 'First Name', 'Joined']);
    ws.addRow([{ text: 'x@xlsx.test', hyperlink: 'mailto:x@xlsx.test' }, { richText: [{ text: 'Ri' }, { text: 'ta' }] }, new Date('2026-01-02T00:00:00Z')]);
    wb.addWorksheet('Other').addRow(['a']);
    const file = path.join(os.tmpdir(), `mailer-test-${Date.now()}.xlsx`);
    tmpFiles.push(file);
    await wb.xlsx.writeFile(file);
    assert.deepEqual(await parse.xlsxSheets(file), ['Leads', 'Other']);
    const { headers, rows } = await parse.parseXlsxFile(file);
    assert.deepEqual(headers, ['Email', 'First Name', 'Joined']);
    assert.deepEqual(rows[0], ['x@xlsx.test', 'Rita', '2026-01-02']);
  });

  await t.test('chunked processing continues across runs and dedupes across chunks', async () => {
    const lines = ['email,first_name'];
    for (let i = 0; i < 1200; i++) lines.push(`bulk${i}@chunk.test,N${i}`);
    lines.push('bulk0@chunk.test,Again');
    const id = await makeImport(admin.id, tmpWrite(lines.join('\n')), { options: { existing: 'update' } });
    await db('imports').where({ id }).update({ status: 'queued' });
    // A job whose deadline already passed processes nothing and queues a continuation.
    const first = await importer.processImportJob({ importId: id }, { deadline: Date.now() - 1 });
    assert.equal(first.done, false);
    assert.ok(await db('jobs').where({ type: 'import.process' }).first(), 'continuation job enqueued');
    let runs = 0;
    let r;
    do {
      r = await importer.processImport(id, { deadline: Date.now() + 5 });
      runs++;
    } while (!r.done && runs < 20);
    assert.equal(r.done, true);
    assert.ok(runs >= 2, 'took multiple runs');
    const totals = j((await db('imports').where({ id }).first()).totals_json);
    assert.equal(totals.imported, 1200);
    assert.equal(totals.duplicates, 1);
  });

  await t.test('sheet URL normalisation rejects unsafe links', () => {
    assert.equal(parse.sheetCsvUrl('https://docs.google.com/spreadsheets/d/abc123/edit#gid=42'), 'https://docs.google.com/spreadsheets/d/abc123/export?format=csv&gid=42');
    assert.equal(parse.sheetCsvUrl('http://docs.google.com/x'), null);
    assert.equal(parse.sheetCsvUrl('https://127.0.0.1/x.csv'), null);
    assert.match(parse.sheetCsvUrl('https://docs.google.com/spreadsheets/d/e/XYZ/pub?gid=0&single=true'), /output=csv/);
  });

  await t.test('web: pages render, upload wizard, bulk tag, erase keeps suppression', async () => {
    const app = createApp();
    const agent = request.agent(app);
    await login(agent);
    const lead = await db('leads').where({ email: 'jane@acme.test' }).first();

    for (const url of ['/leads', '/leads?q=jane', `/leads/${lead.id}`, '/leads/new', '/imports', '/imports/new', '/suppressions', '/imports/sample.csv']) {
      const res = await agent.get(url);
      assert.equal(res.status, 200, `${url} -> ${res.status}`);
    }
    const list = await agent.get('/leads?q=jane');
    assert.match(list.text, /jane@acme\.test/);

    const token = await csrf(agent, '/imports/new');
    const up = await agent.post(`/imports?_csrf=${encodeURIComponent(token)}`)
      .field('source', 'file')
      .attach('file', Buffer.from('Email,First Name,Opener\nweb1@site.test,Web,Hello there\n'), 'web.csv');
    assert.equal(up.status, 302, up.text);
    const mapUrl = up.headers.location;
    assert.match(mapUrl, /^\/imports\/\d+\/map$/);
    const mapPage = await agent.get(mapUrl);
    assert.equal(mapPage.status, 200);
    assert.match(mapPage.text, /Opener/);
    const impId = Number(mapUrl.split('/')[2]);
    const run = await agent.post(`/imports/${impId}/run`).type('form').send({
      _csrf: token, dest_0: 'std:email', dest_1: 'std:first_name', dest_2: 'content', key_2: 'opener', target: 'pool', existing: 'update', list_tag: 'web',
    });
    assert.equal(run.status, 302);
    const show = await agent.get(`/imports/${impId}`);
    assert.equal(show.status, 200);
    const web1 = await db('leads').where({ email: 'web1@site.test' }).first();
    assert.equal(j(web1.content_json).opener, 'Hello there');

    const bulk = await agent.post('/leads/bulk').type('form').send({ _csrf: token, action: 'tag_add', tag: 'vip', ids: [String(web1.id), String(lead.id)] });
    assert.equal(bulk.status, 302);
    assert.equal(Number((await db('lead_tags').where({ tag: 'vip' }).count({ n: '*' }).first()).n), 2);

    const exp = await agent.get('/leads/export?tag=vip');
    assert.equal(exp.status, 200);
    assert.match(exp.text, /web1@site\.test/);

    const addSup = await agent.post('/suppressions').type('form').send({ _csrf: token, values: 'x@nope.test\ncompetitor.test\nnot valid' });
    assert.equal(addSup.status, 302);
    assert.ok(await db('suppressions').where({ value: 'competitor.test', type: 'domain' }).first());

    const lead2 = await createLead({ email: 'erase-me@gone.test' });
    await db('notes').insert({ lead_id: lead2.id, user_id: admin.id, body: 'hi', created_at: now(), updated_at: now() });
    const bad = await agent.post(`/leads/${lead2.id}/erase`).type('form').send({ _csrf: token, confirm_email: 'wrong@x.test' });
    assert.equal(bad.status, 422);
    const er = await agent.post(`/leads/${lead2.id}/erase`).type('form').send({ _csrf: token, confirm_email: 'erase-me@gone.test' });
    assert.equal(er.status, 302);
    assert.equal(await db('leads').where({ id: lead2.id }).first(), undefined);
    assert.equal(await db('notes').where({ lead_id: lead2.id }).first(), undefined);
    const sup = await db('suppressions').where({ value: 'erase-me@gone.test' }).first();
    assert.equal(sup.reason, 'erased');

    const exportJson = await agent.get(`/leads/${lead.id}/export.json`);
    assert.equal(exportJson.status, 200);
    assert.equal(JSON.parse(exportJson.text).lead.email, 'jane@acme.test');
  });

  for (const f of tmpFiles) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  const reports = await db('imports').whereNotNull('error_report_path').pluck('error_report_path');
  for (const f of reports) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  await db.destroy();
});
