'use strict';
/** /suppressions — global suppression list (FR-UNS-1/6). */
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const { db, now } = require('../../db');
const config = require('../../config');
const { isValidEmail, normalizeEmail } = require('../../lib/email');
const { isAdmin } = require('../../services/access');
const { addSuppression, removeSuppression } = require('../../services/suppression');
const { stopLead } = require('../../services/leadState');
const { audit } = require('../../services/audit');
const { paginate } = require('../../services/paginate');
const { HttpError, flash, back, idParam } = require('../../web/middleware');
const { parseCsvFile } = require('./parse');
const { csvCell } = require('./service');

const router = express.Router();
const STYLES = ['/public/css/leads.css'];
const REASONS = ['unsubscribed', 'hard_bounce', 'complaint', 'manual', 'reply_request', 'erased'];
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

fs.mkdirSync(config.dirs.uploads, { recursive: true });
const upload = multer({ dest: config.dirs.uploads, limits: { fileSize: config.maxUploadBytes, files: 1 } });

/** Classify a raw entry -> { value, type } or null. */
function parseEntry(raw) {
  let v = String(raw || '').trim().toLowerCase().replace(/^mailto:/, '').replace(/^["'<]+|["'>,;]+$/g, '');
  if (!v) return null;
  if (v.startsWith('@')) v = v.slice(1);
  if (v.includes('@')) {
    const e = normalizeEmail(v);
    return isValidEmail(e) ? { value: e, type: 'email' } : null;
  }
  v = v.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  return DOMAIN_RE.test(v) ? { value: v, type: 'domain' } : null;
}

/** Add entries, stopping active enrollments of suppressed emails/domains. */
async function addEntries(entries, { reason = 'manual', source, userId }) {
  let added = 0;
  for (const e of entries) {
    const exists = await db('suppressions').where({ value: e.value }).first();
    await addSuppression(e.value, reason, { source, userId });
    if (!exists) added++;
    const leadIds = e.type === 'email'
      ? await db('leads').where({ email: e.value }).pluck('id')
      : await db('leads').where({ email_domain: e.value }).pluck('id');
    for (const id of leadIds) await stopLead(id, 'stopped', 'suppressed', { userId });
    if (e.type === 'domain' && leadIds.length) {
      await db('leads').whereIn('id', leadIds).update({ global_status: 'suppressed', updated_at: now() });
    }
  }
  return added;
}

function readFilters(q) {
  return {
    q: String(q.q || '').trim().toLowerCase().slice(0, 120),
    type: ['email', 'domain'].includes(q.type) ? q.type : '',
    reason: REASONS.includes(q.reason) ? q.reason : '',
  };
}

function listQuery(f) {
  const qb = db('suppressions').leftJoin('users', 'users.id', 'suppressions.created_by');
  if (f.q) qb.where('suppressions.value', 'like', `%${f.q}%`);
  if (f.type) qb.where('suppressions.type', f.type);
  if (f.reason) qb.where('suppressions.reason', f.reason);
  return qb;
}

router.get('/', async (req, res) => {
  const f = readFilters(req.query);
  const p = await paginate(listQuery(f).select('suppressions.*', 'users.name as user_name').orderBy('suppressions.created_at', 'desc').orderBy('suppressions.id', 'desc'), { page: req.query.page, perPage: 50 });
  const counts = await db('suppressions').select('reason').count({ n: '*' }).groupBy('reason');
  res.page('suppressions/index', {
    title: 'Suppression list', styles: STYLES, p, f, REASONS,
    counts: Object.fromEntries(counts.map((c) => [c.reason, Number(c.n)])),
    total: counts.reduce((s, c) => s + Number(c.n), 0),
  });
});

router.post('/', async (req, res) => {
  const lines = String(req.body.values || '').split(/[\n,;\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) throw new HttpError(422, 'Enter at least one email address or domain.');
  if (lines.length > 10000) throw new HttpError(422, 'Add at most 10,000 entries at once (use CSV import for more).');
  const entries = [];
  const invalid = [];
  for (const l of lines) {
    const e = parseEntry(l);
    if (e) entries.push(e); else invalid.push(l);
  }
  const added = await addEntries(entries, { reason: 'manual', source: 'manual', userId: req.user.id });
  await audit(req, 'suppression.add', { meta: { added, invalid: invalid.length } });
  flash(req, added ? 'success' : 'info', `${added} entr${added === 1 ? 'y' : 'ies'} added${entries.length - added ? `, ${entries.length - added} already listed` : ''}${invalid.length ? `, ${invalid.length} invalid skipped (${invalid.slice(0, 3).join(', ')}${invalid.length > 3 ? '…' : ''})` : ''}.`);
  res.redirect('/suppressions');
});

router.post('/import', upload.single('file'), async (req, res) => {
  if (!req.file) throw new HttpError(422, 'Choose a CSV file.');
  try {
    const { headers, rows } = parseCsvFile(req.file.path);
    let col = headers.findIndex((h) => /^(email|e-mail|email address|value|domain|address)$/i.test(h.trim()));
    const all = col >= 0 ? rows.map((r) => r[col]) : [headers[0], ...rows.map((r) => r[0])];
    if (col < 0) col = 0;
    const entries = all.map(parseEntry).filter(Boolean);
    const reason = REASONS.includes(req.body.reason) ? req.body.reason : 'manual';
    const added = await addEntries(entries, { reason, source: 'csv_import', userId: req.user.id });
    await audit(req, 'suppression.import', { meta: { added, rows: all.length } });
    flash(req, 'success', `Imported ${added} new entr${added === 1 ? 'y' : 'ies'} (${all.length - entries.length} invalid rows skipped).`);
  } finally {
    try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
  }
  res.redirect('/suppressions');
});

router.get('/export', async (req, res) => {
  const f = readFilters(req.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="suppressions-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.write('﻿value,type,reason,source,created_at\n');
  let lastId = 0;
  for (;;) {
    const rows = await listQuery(f).select('suppressions.*').where('suppressions.id', '>', lastId).orderBy('suppressions.id').limit(2000);
    if (!rows.length) break;
    res.write(rows.map((r) => [r.value, r.type, r.reason, r.source, new Date(Number(r.created_at)).toISOString()].map(csvCell).join(',')).join('\n') + '\n');
    lastId = Number(rows[rows.length - 1].id);
    if (rows.length < 2000) break;
  }
  await audit(req, 'suppression.export');
  res.end();
});

router.post('/:id/delete', async (req, res) => {
  if (!isAdmin(req.user)) throw new HttpError(403, 'Only admins can remove suppressions.');
  const row = await db('suppressions').where({ id: idParam(req) }).first();
  if (!row) throw new HttpError(404, 'Entry not found.');
  if (row.reason === 'erased') throw new HttpError(422, 'Erased (GDPR) entries cannot be removed — the person asked never to be contacted.');
  await removeSuppression(row.value);
  await audit(req, 'suppression.remove', { meta: { value: row.value, reason: row.reason } });
  flash(req, 'success', `${row.value} removed from the suppression list.`);
  return back(req, res, '/suppressions');
});

module.exports = router;
module.exports.parseEntry = parseEntry;
