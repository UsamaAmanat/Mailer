'use strict';
/**
 * View helpers, exposed to every EJS template as `h`.
 *   h.icon('mail', 'icon-sm')         inline Lucide SVG
 *   h.badge(status)                    colored status pill
 *   h.categoryBadge(key)               reply-category pill
 *   h.date(ms) h.dateTime(ms) h.timeAgo(ms)
 *   h.num(n) h.pct(part, whole) h.rate(part, whole)
 *   h.truncate(s, n) h.esc(s) h.plural(n, 'lead')
 *   h.qs(query, overrides)            build "?a=1&b=2" preserving filters
 *   h.json(obj)                        safe JSON for <script type="application/json">
 *   h.label(status)                    human label for a status key
 */
const fs = require('fs');
const path = require('path');
const { DateTime } = require('luxon');
const { STATUS_COLORS, STATUS_LABELS, CATEGORY_MAP } = require('../lib/constants');
const { escapeHtml } = require('../lib/html');

const ICON_DIR = path.join(__dirname, '..', '..', 'node_modules', 'lucide-static', 'icons');
const iconCache = new Map();

function icon(name, cls = '') {
  const key = `${name}|${cls}`;
  if (iconCache.has(key)) return iconCache.get(key);
  let svg = '';
  try {
    svg = fs.readFileSync(path.join(ICON_DIR, `${name}.svg`), 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s+/g, ' ')
      .replace(/class="[^"]*"/, `class="icon ${cls}" aria-hidden="true" focusable="false"`)
      .replace(/ width="24" height="24"/, '')
      .trim();
  } catch {
    svg = `<span class="icon ${cls}" aria-hidden="true"></span>`;
  }
  iconCache.set(key, svg);
  return svg;
}

function label(key) {
  if (!key) return '';
  if (STATUS_LABELS[key]) return STATUS_LABELS[key];
  if (CATEGORY_MAP[key]) return CATEGORY_MAP[key].label;
  const s = String(key).replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function badge(status, text) {
  if (!status) return '';
  const color = STATUS_COLORS[status] || 'gray';
  return `<span class="badge badge-${color}">${escapeHtml(text || label(status))}</span>`;
}

function categoryBadge(key) {
  if (!key) return '';
  const c = CATEGORY_MAP[key];
  const color = c ? c.color : 'gray';
  return `<span class="badge badge-${color}"><span class="dot"></span>${escapeHtml(c ? c.label : label(key))}</span>`;
}

function toDt(ms, tz) {
  if (ms === null || ms === undefined || ms === '' || Number(ms) === 0) return null;
  return DateTime.fromMillis(Number(ms), tz ? { zone: tz } : {});
}

const date = (ms, tz) => { const d = toDt(ms, tz); return d ? d.toFormat('d LLL yyyy') : '—'; };
const dateTime = (ms, tz) => { const d = toDt(ms, tz); return d ? d.toFormat('d LLL yyyy, HH:mm') : '—'; };
const time = (ms, tz) => { const d = toDt(ms, tz); return d ? d.toFormat('HH:mm') : '—'; };

function timeAgo(ms) {
  if (!ms) return '—';
  const diff = Date.now() - Number(ms);
  const abs = Math.abs(diff);
  const fut = diff < 0;
  const fmt = (n, u) => (fut ? `in ${n}${u}` : `${n}${u} ago`);
  if (abs < 45000) return fut ? 'in a moment' : 'just now';
  if (abs < 3600000) return fmt(Math.round(abs / 60000), 'm');
  if (abs < 86400000) return fmt(Math.round(abs / 3600000), 'h');
  if (abs < 7 * 86400000) return fmt(Math.round(abs / 86400000), 'd');
  return date(ms);
}

const num = (n) => (n === null || n === undefined || n === '' ? '0' : Number(n).toLocaleString('en-US'));

function rate(part, whole) {
  const w = Number(whole) || 0;
  return w ? (Number(part) || 0) / w : 0;
}

function pct(part, whole, digits = 1) {
  const w = Number(whole) || 0;
  if (!w) return '—';
  return `${((Number(part) || 0) * 100 / w).toFixed(digits)}%`;
}

function truncate(s, n = 80) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function plural(n, word, pluralWord) {
  const c = Number(n) || 0;
  return `${num(c)} ${c === 1 ? word : pluralWord || word + 's'}`;
}

function qs(query = {}, overrides = {}) {
  const params = new URLSearchParams();
  const merged = { ...query, ...overrides };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => params.append(k, x));
    else params.set(k, v);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function json(obj) {
  return JSON.stringify(obj ?? null).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function initials(name, email) {
  const src = String(name || email || '?').trim();
  const parts = src.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

module.exports = { icon, label, badge, categoryBadge, date, dateTime, time, timeAgo, num, rate, pct, truncate, plural, qs, json, initials, esc: escapeHtml };
