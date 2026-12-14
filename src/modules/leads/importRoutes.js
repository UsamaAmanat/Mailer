'use strict';
/** /imports — upload/link a source, map columns, run, track progress (FR-IMP-*). */
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const { db, now, j, js } = require('../../db');
const config = require('../../config');
const { isAdmin, canEditCampaign } = require('../../services/access');
const { audit } = require('../../services/audit');
const { enqueue } = require('../../services/jobs');
const { paginate } = require('../../services/paginate');
const { HttpError, flash, idParam } = require('../../web/middleware');
const parse = require('./parse');
const mapping = require('./mapping');
const importer = require('./importer');
const { enrollableCampaigns } = require('./service');

const router = express.Router();
const STYLES = ['/public/css/leads.css'];
const TAG_RE = /^[\w .:+-]{1,64}$/;

fs.mkdirSync(config.dirs.uploads, { recursive: true });
const upload = multer({
  dest: config.dirs.uploads,
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    if (parse.typeFromName(file.originalname)) return cb(null, true);
    return cb(new HttpError(422, 'Upload a .csv, .tsv, .txt or .xlsx file (old .xls is not supported — save it as .xlsx).'));
  },
});

function canSee(user, imp) {
  return isAdmin(user) || Number(imp.user_id) === Number(user.id);
}

async function loadImport(req) {
  const imp = await db('imports').where({ id: idParam(req) }).first();
  if (!imp || !canSee(req.user, imp)) throw new HttpError(404, 'Import not found.');
  return imp;
}

function safeUnlink(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* gone */ }
}

// ------------------------------------------------------------------ list
router.get('/', async (req, res) => {
  const q = db('imports').leftJoin('users', 'users.id', 'imports.user_id').leftJoin('campaigns', 'campaigns.id', 'imports.campaign_id')
    .select('imports.*', 'users.name as user_name', 'campaigns.name as campaign_name').orderBy('imports.created_at', 'desc');
  if (!isAdmin(req.user)) q.where('imports.user_id', req.user.id);
  const p = await paginate(q, { page: req.query.page, perPage: 25 });
  const active = p.rows.some((r) => ['queued', 'processing'].includes(r.status));
  res.page('imports/index', { title: 'Imports', styles: STYLES, p, active });
});

// ------------------------------------------------------------------ sample file
const SAMPLE_CSV = [
  'email,first_name,last_name,company,title,website,country,timezone,pain_point,icebreaker,step1_subject,step1_body,step2_body',
  'jane@acme.com,Jane,Doe,Acme Inc,Head of Ops,acme.com,US,America/New_York,manual invoicing,"Loved your talk at OpsConf","Quick question about {{company}}","{Hi|Hello} {{first_name}},\n\n{{icebreaker}}. Are you still handling {{pain_point}} by hand?",',
  'omar@beta.io,Omar,Khan,Beta,CTO,beta.io,AE,,slow onboarding,,,,"Following up, {{first_name | ""there""}} - worth a quick chat?"',
].join('\n');

router.get('/sample.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leads-sample.csv"');
  res.send('﻿' + SAMPLE_CSV + '\n');
});

// ------------------------------------------------------------------ new (step 1)
router.get('/new', async (req, res) => {
  res.page('imports/new', { title: 'Import leads', styles: STYLES, campaignId: Number(req.query.campaign_id) || '', source: req.query.source === 'gsheet' ? 'gsheet' : 'file' });
});

router.post('/', upload.single('file'), async (req, res) => {
  const campaignId = Number(req.body.campaign_id) || null;
  const sourceType = req.body.source === 'gsheet' ? 'gsheet' : 'file';
  let filePath;
  let type;
  let name;
  let sourceUrl = null;
  const options = {};
  try {
    if (sourceType === 'gsheet') {
      sourceUrl = String(req.body.sheet_url || '').trim();
      if (!parse.sheetCsvUrl(sourceUrl)) throw new HttpError(422, 'Enter a valid https:// Google Sheets or CSV link.');
      filePath = await parse.downloadCsv(sourceUrl);
      type = 'gsheet';
      name = String(req.body.sheet_name || '').trim() || 'Google Sheet';
    } else {
      if (!req.file) throw new HttpError(422, 'Choose a file to upload.');
      filePath = req.file.path;
      type = parse.typeFromName(req.file.originalname);
      name = req.file.originalname;
      if (type === 'xlsx') {
        options.sheets = await parse.xlsxSheets(filePath);
        options.sheet = options.sheets[0] || null;
      }
    }
    const parsed = await parse.readSource(type === 'gsheet' ? 'csv' : type, filePath, options.sheet);
    if (!parsed.headers.length) throw new HttpError(422, 'The file appears to be empty.');
    if (!parsed.rows.length) throw new HttpError(422, 'The file has a header row but no data rows.');
    const id = await importer.createImport({ userId: req.user.id, sourceType: type, sourceName: name, sourceUrl, filePath, parsed, options, campaignId });
    await audit(req, 'import.create', { entity: 'import', entityId: id, meta: { type, rows: parsed.rows.length } });
    res.redirect(`/imports/${id}/map`);
  } catch (err) {
    safeUnlink(filePath || req.file?.path);
    if (err instanceof HttpError) throw err;
    throw new HttpError(422, `Could not read that source: ${err.message}`);
  }
});

// ------------------------------------------------------------------ mapping (step 2)
router.get('/:id/map', async (req, res) => {
  const imp = await loadImport(req);
  if (!['uploaded', 'failed', 'done'].includes(imp.status)) return res.redirect(`/imports/${imp.id}`);
  if (!imp.file_path || !fs.existsSync(imp.file_path)) {
    if (imp.source_type !== 'gsheet') throw new HttpError(410, 'The uploaded file is no longer available. Please upload it again.');
  }
  const options = j(imp.options_json, {});
  let headers = j(imp.headers_json, []);
  let sample = j(imp.sample_json, []);
  if (imp.source_type === 'xlsx' && req.query.sheet && (options.sheets || []).includes(req.query.sheet) && req.query.sheet !== options.sheet) {
    options.sheet = req.query.sheet;
    const parsed = await parse.readSource('xlsx', imp.file_path, options.sheet);
    headers = parsed.headers;
    sample = parsed.rows.slice(0, 5);
    await db('imports').where({ id: imp.id }).update({
      options_json: js(options), headers_json: js(headers), sample_json: js(sample), total_rows: parsed.rows.length, mapping_json: null, updated_at: now(),
    });
    imp.total_rows = parsed.rows.length;
  }
  const presets = await db('import_presets').where((w) => w.where({ user_id: req.user.id }).orWhereNull('user_id')).orderBy('name');
  let current;
  const preset = req.query.preset ? presets.find((p) => Number(p.id) === Number(req.query.preset)) : null;
  if (preset) current = mapping.applyPreset(headers, j(preset.mapping_json, {}));
  else if (imp.mapping_json && !req.query.sheet) current = j(imp.mapping_json, []);
  else current = mapping.autoMap(headers);
  const campaigns = await enrollableCampaigns(req.user);
  res.page('imports/map', {
    title: 'Map columns', styles: STYLES, imp, options, headers, sample, current, presets, presetId: preset ? preset.id : null,
    campaigns, dest: mapping.destinationOptions(), parseDest: mapping.parseDest,
    defaults: { campaign_id: options.campaign_id || imp.campaign_id || '', list_tag: imp.list_tag || '', existing: options.existing || 'update', skip_other: options.skip_other !== false, validate: !!options.validate, resync: !!imp.resync_enabled },
    errors: [],
  });
});

// ------------------------------------------------------------------ run (step 3)
router.post('/:id/run', async (req, res) => {
  const imp = await loadImport(req);
  if (['queued', 'processing'].includes(imp.status)) return res.redirect(`/imports/${imp.id}`);
  const headers = j(imp.headers_json, []);
  const { mapping: map, errors } = mapping.mappingFromForm(req.body, headers);
  const options = { ...j(imp.options_json, {}) };
  options.existing = req.body.existing === 'skip' ? 'skip' : 'update';
  options.skip_other = req.body.skip_other === 'on';
  options.validate = req.body.validate === 'on';
  const listTag = String(req.body.list_tag || '').trim();
  if (listTag && !TAG_RE.test(listTag)) errors.push('List tag may only contain letters, numbers, spaces and - _ . : +');
  let campaignId = null;
  if (req.body.target === 'campaign') {
    const c = await db('campaigns').where({ id: Number(req.body.campaign_id) || 0 }).first();
    if (!c || !canEditCampaign(req.user, c)) errors.push('Choose a campaign to add the leads to.');
    else if (['archived', 'completed'].includes(c.status)) errors.push('That campaign is archived or completed.');
    else campaignId = c.id;
  }
  if (errors.length) {
    const presets = await db('import_presets').where({ user_id: req.user.id }).orderBy('name');
    return res.status(422).page('imports/map', {
      title: 'Map columns', styles: STYLES, imp, options, headers, sample: j(imp.sample_json, []), current: map, presets, presetId: null,
      campaigns: await enrollableCampaigns(req.user), dest: mapping.destinationOptions(), parseDest: mapping.parseDest,
      defaults: { campaign_id: req.body.campaign_id || '', list_tag: listTag, existing: options.existing, skip_other: options.skip_other, validate: options.validate, resync: req.body.resync === 'on' },
      errors,
    });
  }
  const presetName = String(req.body.preset_name || '').trim().slice(0, 120);
  if (presetName) {
    const presetMap = Object.fromEntries(map.map((m) => [m.header, m.dest]));
    const t = now();
    await db('import_presets').insert({ user_id: req.user.id, name: presetName, mapping_json: js(presetMap), created_at: t, updated_at: t });
  }
  if (imp.source_type === 'gsheet' && (!imp.file_path || !fs.existsSync(imp.file_path))) {
    const file = await parse.downloadCsv(imp.source_url);
    const parsed = await parse.readSource('csv', file);
    await db('imports').where({ id: imp.id }).update({ file_path: file, total_rows: parsed.rows.length, headers_json: js(parsed.headers) });
  }
  await db('imports').where({ id: imp.id }).update({
    mapping_json: js(map), options_json: js(options), list_tag: listTag || null, campaign_id: campaignId,
    resync_enabled: imp.source_type === 'gsheet' && req.body.resync === 'on' ? 1 : 0, updated_at: now(),
  });
  await audit(req, 'import.run', { entity: 'import', entityId: imp.id, meta: { campaignId, options } });
  const r = await importer.startImport(imp.id);
  if (r.done) flash(req, 'success', 'Import finished.');
  res.redirect(`/imports/${imp.id}`);
});

// ------------------------------------------------------------------ detail & progress
async function detailLocals(imp) {
  const [campaign, user] = await Promise.all([
    imp.campaign_id ? db('campaigns').where({ id: imp.campaign_id }).first('id', 'name') : null,
    imp.user_id ? db('users').where({ id: imp.user_id }).first('id', 'name', 'email') : null,
  ]);
  return {
    imp, campaign, owner: user, totals: { ...importer.emptyTotals(), ...j(imp.totals_json, {}) },
    map: j(imp.mapping_json, []), options: j(imp.options_json, {}), parseDest: mapping.parseDest,
    hasReport: !!(imp.error_report_path && fs.existsSync(imp.error_report_path)),
  };
}

router.get('/:id', async (req, res) => {
  const imp = await loadImport(req);
  if (imp.status === 'uploaded') return res.redirect(`/imports/${imp.id}/map`);
  res.page('imports/show', { title: imp.source_name || 'Import', styles: STYLES, ...(await detailLocals(imp)) });
});

router.get('/:id/progress', async (req, res) => {
  const imp = await loadImport(req);
  if (!['queued', 'processing'].includes(imp.status)) {
    res.set('HX-Refresh', 'true');
    return res.status(200).send('');
  }
  res.partial('imports/_progress', await detailLocals(imp));
});

router.get('/:id/rejected.csv', async (req, res) => {
  const imp = await loadImport(req);
  if (!imp.error_report_path || !fs.existsSync(imp.error_report_path)) throw new HttpError(404, 'No rejected rows report for this import.');
  res.download(imp.error_report_path, `import-${imp.id}-rejected.csv`);
});

router.post('/:id/resync', async (req, res) => {
  const imp = await loadImport(req);
  if (imp.source_type !== 'gsheet') throw new HttpError(422, 'Only Google Sheet imports can be re-synced.');
  if (['queued', 'processing'].includes(imp.status)) throw new HttpError(422, 'This import is already running.');
  await enqueue('import.resync', { importId: imp.id });
  flash(req, 'success', 'Re-sync queued. New rows will be imported within a minute or two.');
  res.redirect(`/imports/${imp.id}`);
});

router.post('/:id/delete', async (req, res) => {
  const imp = await loadImport(req);
  if (imp.status === 'processing') throw new HttpError(422, 'Wait for the import to finish before deleting it.');
  safeUnlink(imp.file_path);
  safeUnlink(imp.error_report_path);
  await db('imports').where({ id: imp.id }).del();
  await audit(req, 'import.delete', { entity: 'import', entityId: imp.id });
  flash(req, 'success', 'Import record deleted. Imported leads were kept.');
  res.redirect('/imports');
});

router.post('/presets/:id/delete', async (req, res) => {
  const p = await db('import_presets').where({ id: idParam(req) }).first();
  if (!p || (!isAdmin(req.user) && Number(p.user_id) !== Number(req.user.id))) throw new HttpError(404, 'Preset not found.');
  await db('import_presets').where({ id: p.id }).del();
  flash(req, 'success', 'Mapping preset deleted.');
  res.redirect(req.body.back && String(req.body.back).startsWith('/imports/') ? String(req.body.back) : '/imports');
});

module.exports = router;
