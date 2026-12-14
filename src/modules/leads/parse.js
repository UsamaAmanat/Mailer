'use strict';
/**
 * Source parsing for lead imports (FR-IMP-1/2): CSV (auto-detected delimiter,
 * BOM, quoted multiline), XLSX (chosen sheet) and published Google Sheets (CSV).
 * All parsers return { headers: string[], rows: string[][] }.
 */
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const ExcelJS = require('exceljs');
const config = require('../../config');
const { randomAlnum } = require('../../lib/crypto');

/** Detect the delimiter from the first logical line (quotes respected). */
function detectDelimiter(text) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < text.length && i < 20000; i++) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  let best = ',';
  for (const d of [';', '\t']) if (counts[d] > counts[best]) best = d;
  return best;
}

/** Make headers unique and non-empty. */
function normalizeHeaders(raw) {
  const used = new Set();
  return raw.map((h, i) => {
    const base = String(h ?? '').replace(/^﻿/, '').trim() || `Column ${i + 1}`;
    let name = base;
    let n = 2;
    while (used.has(name.toLowerCase())) name = `${base} (${n++})`;
    used.add(name.toLowerCase());
    return name;
  });
}

function finalize(matrix) {
  const nonEmpty = matrix.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? '').trim() !== ''));
  if (!nonEmpty.length) return { headers: [], rows: [] };
  const headers = normalizeHeaders(nonEmpty[0]);
  const rows = nonEmpty.slice(1).map((r) => headers.map((_, i) => String(r[i] ?? '').trim()));
  return { headers, rows };
}

/** Parse CSV text. */
function parseCsvText(text) {
  const clean = String(text).replace(/^﻿/, '');
  if (!clean.trim()) return { headers: [], rows: [] };
  const delimiter = detectDelimiter(clean);
  const matrix = parse(clean, {
    delimiter,
    bom: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
  });
  return finalize(matrix);
}

/** Parse a CSV file from disk. */
function parseCsvFile(file) {
  return parseCsvText(fs.readFileSync(file, 'utf8'));
}

/** Convert an ExcelJS cell value to a plain string. */
function cellToString(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.text !== undefined) return typeof v.text === 'object' ? cellToString(v.text) : String(v.text);
    if (v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, '');
    if (v.result !== undefined) return cellToString(v.result);
    if (v.error) return '';
    return '';
  }
  return String(v);
}

/** List worksheet names of an XLSX file. */
async function xlsxSheets(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.worksheets.map((ws) => ws.name);
}

/** Parse one worksheet (by name, default first) of an XLSX file. */
async function parseXlsxFile(file, sheetName) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = (sheetName && wb.getWorksheet(sheetName)) || wb.worksheets[0];
  if (!ws) return { headers: [], rows: [] };
  const matrix = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals = Array.isArray(row.values) ? row.values : [];
    const out = [];
    for (let i = 1; i < vals.length; i++) out.push(cellToString(vals[i]));
    matrix.push(out);
  });
  return finalize(matrix);
}

/**
 * Turn a Google Sheets link into a CSV export URL. Published links
 * (/pub?output=csv) are kept; /edit links become /export?format=csv&gid=..
 * Other https URLs are returned unchanged.
 */
function sheetCsvUrl(input) {
  let u;
  try { u = new URL(String(input).trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '[::1]') return null;
  if (host === 'docs.google.com' && u.pathname.includes('/spreadsheets/')) {
    if (/\/pub$/.test(u.pathname) || u.pathname.endsWith('/export')) {
      if (/\/pub$/.test(u.pathname)) u.searchParams.set('output', 'csv');
      return u.toString();
    }
    const m = /\/spreadsheets\/d\/([^/]+)/.exec(u.pathname);
    if (!m) return null;
    const gid = u.searchParams.get('gid') || (/gid=(\d+)/.exec(u.hash) || [])[1] || '0';
    return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`;
  }
  return u.toString();
}

/** Download a CSV URL into the uploads dir (size-capped, 30s timeout). Returns file path. */
async function downloadCsv(url) {
  const target = sheetCsvUrl(url);
  if (!target) throw new Error('Enter a valid https:// Google Sheets or CSV link.');
  const res = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(30000), headers: { Accept: 'text/csv,text/plain,*/*' } });
  if (!res.ok) throw new Error(`Could not download the sheet (HTTP ${res.status}). Make sure it is published to the web as CSV or shared with "anyone with the link".`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len && len > config.maxUploadBytes) throw new Error('The sheet is too large.');
  const ctype = String(res.headers.get('content-type') || '');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > config.maxUploadBytes) throw new Error('The sheet is too large.');
    chunks.push(Buffer.from(chunk));
  }
  const buf = Buffer.concat(chunks);
  if (/text\/html/i.test(ctype) && /<html/i.test(buf.subarray(0, 2000).toString('utf8'))) {
    throw new Error('The link returned a web page, not CSV. In Google Sheets use File → Share → Publish to web → CSV.');
  }
  fs.mkdirSync(config.dirs.uploads, { recursive: true });
  const file = path.join(config.dirs.uploads, `sheet-${Date.now()}-${randomAlnum(8)}.csv`);
  fs.writeFileSync(file, buf);
  return file;
}

/** Source type from a filename. */
function typeFromName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (['.csv', '.txt', '.tsv'].includes(ext)) return 'csv';
  if (ext === '.xlsx') return 'xlsx';
  return null;
}

/** Parse an import's source file according to its type. */
async function readSource(type, file, sheet) {
  if (!file || !fs.existsSync(file)) throw new Error('The source file is no longer available. Please upload it again.');
  if (type === 'xlsx') return parseXlsxFile(file, sheet);
  return parseCsvFile(file);
}

module.exports = { detectDelimiter, parseCsvText, parseCsvFile, parseXlsxFile, xlsxSheets, cellToString, sheetCsvUrl, downloadCsv, typeFromName, readSource, normalizeHeaders };
