'use strict';
/**
 * Lead import processing (FR-IMP-5..14, §4.3.1).
 *
 * Imports are processed in chunks of CHUNK rows. A run stops at the deadline;
 * the job handler then enqueues a continuation so large files finish across
 * several worker ticks. Progress is persisted in imports.processed_rows/totals_json.
 */
const fs = require('fs');
const path = require('path');
const { db, now, j, js, insertId } = require('../../db');
const config = require('../../config');
const log = require('../../lib/logger')('imports');
const { isValidEmail, domainOf } = require('../../lib/email');
const { resolveTimezone } = require('../../lib/geo');
const { validZone } = require('../../lib/schedule');
const { suppressedSet } = require('../../services/suppression');
const { enrollLeads } = require('../../services/enrollment');
const { campaignSettings } = require('../../services/campaignSettings');
const { getSetting } = require('../../services/settings');
const { notify } = require('../../services/notify');
const { enqueue } = require('../../services/jobs');
const { readSource, downloadCsv } = require('./parse');
const { mapRow, fieldsFromMapping } = require('./mapping');

const CHUNK = 500;
const INLINE_MAX_ROWS = 2000;
const RESYNC_EVERY_MS = 6 * 3600000;
const REPORT_TTL_MS = 7 * 86400000;
const STD_UPDATABLE = ['first_name', 'last_name', 'company', 'title', 'website', 'phone', 'city', 'country', 'linkedin_url'];

function emptyTotals() {
  return {
    total: 0, imported: 0, updated: 0, skipped_existing: 0, duplicates: 0, invalid: 0, suppressed: 0,
    enrolled: 0, already_in_campaign: 0, skipped_other_campaign: 0, skipped_inactive: 0,
  };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportPath(importId) {
  return path.join(config.dirs.uploads, `import-${importId}-rejected.csv`);
}

function appendReport(imp, lines) {
  if (!lines.length) return imp.error_report_path;
  const file = imp.error_report_path || reportPath(imp.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '﻿row,email,reason\n');
  fs.appendFileSync(file, lines.map((l) => `${l.row},${csvCell(l.email)},${csvCell(l.reason)}`).join('\n') + '\n');
  return file;
}

function safeUnlink(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

/** Register custom/content keys so the campaign editor can offer them as variables. */
async function registerFields(mapping) {
  const t = now();
  for (const f of fieldsFromMapping(mapping)) {
    await db('lead_fields').insert({ key: f.key, label: String(f.label).slice(0, 120), kind: f.kind, created_at: t, updated_at: t })
      .onConflict('key').merge(['kind', 'updated_at']);
  }
}

async function defaultTimezone(imp) {
  if (imp.campaign_id) {
    const c = await db('campaigns').where({ id: imp.campaign_id }).first();
    if (c) return campaignSettings(c).timezone;
  }
  const general = await getSetting('general');
  return validZone(general.default_timezone) ? general.default_timezone : config.defaultTimezone;
}

function tzFor(m, existing, fallback) {
  const custom = { ...(existing ? j(existing.custom_json, {}) : {}), ...m.custom };
  const state = custom.state || custom.region || custom.province || custom.state_code || '';
  const tzRaw = m.std.timezone || (existing && existing.timezone_source === 'column' ? existing.timezone : '');
  return resolveTimezone({ timezone: tzRaw, country: m.std.country || existing?.country, state }, fallback);
}

/**
 * Process one chunk of rows.
 * @returns {Promise<{ leadIds:number[], changedIds:number[] }>}
 */
async function processChunk(imp, rows, startIndex, ctx) {
  const { mapping, options, totals, seen, fallbackTz } = ctx;
  const rejected = [];
  const candidates = [];
  rows.forEach((row, k) => {
    const rowNum = startIndex + k + 2; // +1 header, +1 one-based
    const m = mapRow(row, mapping);
    if (!m.email) {
      totals.invalid++;
      rejected.push({ row: rowNum, email: '', reason: 'Missing email' });
      return;
    }
    if (!isValidEmail(m.email)) {
      totals.invalid++;
      rejected.push({ row: rowNum, email: m.email, reason: 'Invalid email address' });
      return;
    }
    if (seen.has(m.email)) {
      totals.duplicates++;
      rejected.push({ row: rowNum, email: m.email, reason: 'Duplicate in file' });
      return;
    }
    seen.add(m.email);
    candidates.push({ rowNum, m });
  });

  const emails = candidates.map((c) => c.m.email);
  const existingRows = emails.length ? await db('leads').whereIn('email', emails) : [];
  const existing = new Map(existingRows.map((r) => [r.email, r]));
  const suppressed = await suppressedSet(emails);
  const t = now();
  const inserts = [];
  const leadIds = [];
  const changedIds = [];

  for (const { rowNum, m } of candidates) {
    if (suppressed.has(m.email)) {
      totals.suppressed++;
      rejected.push({ row: rowNum, email: m.email, reason: 'Suppressed (unsubscribed, bounced or blocked)' });
      continue;
    }
    const ex = existing.get(m.email);
    if (ex) {
      leadIds.push(Number(ex.id));
      if (options.existing !== 'update') { totals.skipped_existing++; continue; }
      const patch = { updated_at: t };
      for (const f of STD_UPDATABLE) if (m.std[f]) patch[f] = m.std[f];
      if (Object.keys(m.custom).length) patch.custom_json = js({ ...j(ex.custom_json, {}), ...m.custom });
      if (Object.keys(m.content).length) patch.content_json = js({ ...j(ex.content_json, {}), ...m.content });
      if (m.std.timezone || m.std.country || m.custom.state || m.custom.region || !ex.timezone) {
        const tz = tzFor(m, ex, fallbackTz);
        if (tz.timezone) { patch.timezone = tz.timezone; patch.timezone_source = tz.source; }
      }
      await db('leads').where({ id: ex.id }).update(patch);
      totals.updated++;
      changedIds.push(Number(ex.id));
      continue;
    }
    const tz = tzFor(m, null, fallbackTz);
    inserts.push({
      email: m.email, email_domain: domainOf(m.email),
      first_name: m.std.first_name || null, last_name: m.std.last_name || null, company: m.std.company || null,
      title: m.std.title || null, website: m.std.website || null, phone: m.std.phone || null, city: m.std.city || null,
      country: m.std.country || null, linkedin_url: m.std.linkedin_url || null,
      timezone: tz.timezone || null, timezone_source: tz.source,
      custom_json: js(m.custom), content_json: js(m.content),
      validation_status: 'unknown', global_status: 'active',
      owner_user_id: imp.user_id || null, source_import_id: imp.id, created_at: t, updated_at: t,
    });
  }

  if (inserts.length) {
    for (let i = 0; i < inserts.length; i += 250) {
      await db('leads').insert(inserts.slice(i, i + 250)).onConflict('email').ignore();
    }
    const ids = await db('leads').whereIn('email', inserts.map((r) => r.email)).pluck('id');
    ids.forEach((id) => { leadIds.push(Number(id)); changedIds.push(Number(id)); });
    totals.imported += ids.length;
  }

  if (leadIds.length && imp.list_tag) {
    const tagRows = leadIds.map((id) => ({ lead_id: id, tag: imp.list_tag }));
    for (let i = 0; i < tagRows.length; i += 500) await db('lead_tags').insert(tagRows.slice(i, i + 500)).onConflict(['lead_id', 'tag']).ignore();
  }

  if (leadIds.length && imp.campaign_id) {
    const r = await enrollLeads(imp.campaign_id, leadIds, { userId: imp.user_id, skipActiveElsewhere: !!options.skip_other });
    totals.enrolled += r.added;
    totals.already_in_campaign += r.existing;
    totals.skipped_other_campaign += r.otherCampaign;
    totals.skipped_inactive += r.inactive;
    totals.suppressed += r.suppressed;
  }

  if (changedIds.length && options.validate) {
    for (let i = 0; i < changedIds.length; i += 500) await enqueue('validation.run', { leadIds: changedIds.slice(i, i + 500) });
  }

  const reportFile = appendReport(imp, rejected);
  if (reportFile && reportFile !== imp.error_report_path) {
    imp.error_report_path = reportFile;
    await db('imports').where({ id: imp.id }).update({ error_report_path: reportFile });
  }
  return { leadIds, changedIds };
}

/**
 * Process an import until done or the deadline passes.
 * @param {number} importId
 * @param {{ deadline?: number }} [opts]
 * @returns {Promise<{ done: boolean, processed: number, total: number }>}
 */
async function processImport(importId, { deadline = now() + 25000 } = {}) {
  const imp = await db('imports').where({ id: importId }).first();
  if (!imp) return { done: true, processed: 0, total: 0 };
  if (imp.status === 'done' || imp.status === 'failed') return { done: true, processed: imp.processed_rows, total: imp.total_rows };
  const mapping = j(imp.mapping_json, []);
  const options = j(imp.options_json, {});
  let parsed;
  try {
    parsed = await readSource(imp.source_type, imp.file_path, options.sheet);
  } catch (err) {
    await failImport(imp, err.message);
    return { done: true, processed: imp.processed_rows, total: imp.total_rows };
  }
  const rows = parsed.rows;
  const totals = { ...emptyTotals(), ...j(imp.totals_json, {}) };
  totals.total = rows.length;
  let processed = Math.min(Number(imp.processed_rows) || 0, rows.length);

  if (processed === 0) {
    await registerFields(mapping);
    if (imp.error_report_path) { safeUnlink(imp.error_report_path); imp.error_report_path = null; await db('imports').where({ id: imp.id }).update({ error_report_path: null }); }
  }
  await db('imports').where({ id: imp.id }).update({ status: 'processing', total_rows: rows.length, updated_at: now() });

  // Rebuild the within-file "seen" set from rows already processed (dedupe across chunks).
  const seen = new Set();
  for (let i = 0; i < processed; i++) {
    const m = mapRow(rows[i], mapping);
    if (m.email && isValidEmail(m.email)) seen.add(m.email);
  }
  const ctx = { mapping, options, totals, seen, fallbackTz: await defaultTimezone(imp) };

  try {
    while (processed < rows.length && now() < deadline) {
      const chunk = rows.slice(processed, processed + CHUNK);
      await processChunk(imp, chunk, processed, ctx);
      processed += chunk.length;
      await db('imports').where({ id: imp.id }).update({ processed_rows: processed, totals_json: js(totals), updated_at: now() });
    }
  } catch (err) {
    log.error({ err, importId }, 'import chunk failed');
    await failImport(imp, err.message, totals);
    return { done: true, processed, total: rows.length };
  }

  if (processed >= rows.length) {
    await finishImport(imp, totals);
    return { done: true, processed, total: rows.length };
  }
  return { done: false, processed, total: rows.length };
}

async function finishImport(imp, totals) {
  const t = now();
  await db('imports').where({ id: imp.id }).update({
    status: 'done', totals_json: js(totals), finished_at: t, updated_at: t,
    last_synced_at: imp.source_type === 'gsheet' ? t : imp.last_synced_at,
    file_path: null,
  });
  safeUnlink(imp.file_path);
  if (imp.user_id) {
    const parts = [`${totals.imported} new`, `${totals.updated} updated`];
    if (totals.invalid) parts.push(`${totals.invalid} invalid`);
    if (totals.enrolled) parts.push(`${totals.enrolled} added to campaign`);
    await notify({ userIds: [imp.user_id], type: 'import_done', title: `Import finished: ${imp.source_name || 'leads'}`, body: parts.join(' · '), link: `/imports/${imp.id}` });
  }
}

async function failImport(imp, message, totals) {
  const t = now();
  await db('imports').where({ id: imp.id }).update({
    status: 'failed', error: String(message).slice(0, 2000), finished_at: t, updated_at: t,
    ...(totals ? { totals_json: js(totals) } : {}),
  });
  if (imp.user_id) {
    await notify({ userIds: [imp.user_id], type: 'import_failed', title: `Import failed: ${imp.source_name || 'leads'}`, body: String(message).slice(0, 300), link: `/imports/${imp.id}` });
  }
}

/** Job handler 'import.process' -> { importId }. Enqueues a continuation when unfinished. */
async function processImportJob(payload, job) {
  const importId = Number(payload.importId);
  const deadline = job && job.deadline ? job.deadline : now() + 25000;
  const r = await processImport(importId, { deadline });
  if (!r.done) await enqueue('import.process', { importId });
  return r;
}

/**
 * Start processing a queued import: inline for small files (with continuation
 * queued if the time budget runs out), otherwise via the job queue.
 */
async function startImport(importId, { inlineBudgetMs = 20000 } = {}) {
  const imp = await db('imports').where({ id: importId }).first();
  if (!imp) return { done: false };
  await db('imports').where({ id: importId }).update({
    status: 'queued', processed_rows: 0, totals_json: js(emptyTotals()), error: null, finished_at: null, updated_at: now(),
  });
  if (Number(imp.total_rows) <= INLINE_MAX_ROWS) {
    const r = await processImport(importId, { deadline: now() + inlineBudgetMs });
    if (!r.done) await enqueue('import.process', { importId });
    return r;
  }
  await enqueue('import.process', { importId });
  return { done: false, queued: true };
}

/** Job handler 'import.resync' -> { importId }: re-download a Google Sheet and re-run the import. */
async function resyncImportJob(payload) {
  const imp = await db('imports').where({ id: Number(payload.importId) }).first();
  if (!imp || imp.source_type !== 'gsheet' || !imp.source_url) return { skipped: true };
  if (['queued', 'processing'].includes(imp.status)) return { skipped: true, reason: 'busy' };
  const file = await downloadCsv(imp.source_url);
  const parsed = await readSource('csv', file);
  await db('imports').where({ id: imp.id }).update({
    file_path: file, total_rows: parsed.rows.length, headers_json: js(parsed.headers), last_synced_at: now(), updated_at: now(),
  });
  const r = await startImport(imp.id, { inlineBudgetMs: 15000 });
  return { resynced: true, ...r };
}

/** Maintenance step: queue due Google Sheet re-syncs and delete expired rejected-row reports. */
async function runScheduledResyncs({ deadline = now() + 10000 } = {}) {
  let n = 0;
  const t = now();
  const due = await db('imports').where({ source_type: 'gsheet', resync_enabled: 1 }).whereIn('status', ['done', 'failed'])
    .andWhere((w) => w.whereNull('last_synced_at').orWhere('last_synced_at', '<', t - RESYNC_EVERY_MS)).limit(50);
  for (const imp of due) {
    if (now() > deadline) break;
    await db('imports').where({ id: imp.id }).update({ last_synced_at: t });
    await enqueue('import.resync', { importId: imp.id });
    n++;
  }
  const old = await db('imports').whereNotNull('error_report_path').andWhere('finished_at', '<', t - REPORT_TTL_MS).limit(200);
  for (const imp of old) {
    safeUnlink(imp.error_report_path);
    await db('imports').where({ id: imp.id }).update({ error_report_path: null });
    n++;
  }
  return n;
}

/** Create an import record from an already-stored source file. */
async function createImport({ userId, sourceType, sourceName, sourceUrl = null, filePath, parsed, options = {}, campaignId = null }) {
  const t = now();
  return insertId('imports', {
    user_id: userId, source_type: sourceType, source_name: String(sourceName || '').slice(0, 255), source_url: sourceUrl,
    file_path: filePath, headers_json: js(parsed.headers), sample_json: js(parsed.rows.slice(0, 5)),
    options_json: js(options), status: 'uploaded', total_rows: parsed.rows.length, processed_rows: 0,
    totals_json: js(emptyTotals()), campaign_id: campaignId, created_at: t, updated_at: t,
  });
}

module.exports = {
  processImport, processImportJob, resyncImportJob, runScheduledResyncs, startImport, createImport,
  emptyTotals, INLINE_MAX_ROWS, CHUNK,
};
