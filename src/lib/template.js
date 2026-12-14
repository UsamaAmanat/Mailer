'use strict';
/**
 * Template engine for subjects and bodies (FR-TPL-*).
 *
 * Syntax:
 *   {{first_name}}                 variable
 *   {{first_name | "there"}}       variable with fallback (quotes optional)
 *   {Hi|Hello|Hey}                 spintax (needs at least one "|"; nesting allowed)
 *   {{#if company}}..{{else}}..{{/if}}  conditional block (nestable)
 *   \{  \}                         literal braces
 *
 * Normative rendering order (SRS §4.4):
 *   1. content fields (trusted fragments) substituted raw
 *   2. conditional blocks resolved
 *   3. spintax expanded with a deterministic seed
 *   4. data/system variables substituted (HTML-escaped in html format)
 */
const { escapeHtml, textToHtml, looksLikeHtml, sanitizeFragment } = require('./html');

const LBRACE = '\u0001';
const RBRACE = '\u0002';
const PH_OPEN = '\u0003';
const PH_CLOSE = '\u0004';

const VAR_RE = /\{\{\s*([A-Za-z_][\w.]*)\s*(?:\|\s*(?:"([^"]*)"|'([^']*)'|([^}]*?)))?\s*\}\}/g;
const IF_RE = /\{\{#if\s+([A-Za-z_][\w.]*)\s*\}\}((?:(?!\{\{#if\s)[\s\S])*?)\{\{\/if\}\}/;
const SPIN_RE = /\{([^{}]*\|[^{}]*)\}/;

/** FNV-1a 32-bit hash of a string. */
function hashSeed(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic PRNG (mulberry32). Returns () => float in [0,1). */
function seededRandom(seed) {
  let a = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed);
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normKey(key) {
  let k = String(key).trim().toLowerCase();
  if (k.startsWith('custom.') || k.startsWith('lead.') || k.startsWith('content.')) k = k.slice(k.indexOf('.') + 1);
  return k;
}

function isEmpty(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function fallbackOf(m) {
  const fb = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4].trim() : undefined;
  return fb === '' && m[4] !== undefined ? undefined : fb;
}

function protectEscapes(s) {
  return s.replace(/\\\{/g, LBRACE).replace(/\\\}/g, RBRACE);
}
function restoreEscapes(s) {
  return s.split(LBRACE).join('{').split(RBRACE).join('}');
}

/** Expand spintax deterministically. Variables ({{..}}) are protected. */
function spin(text, seed) {
  const rand = seededRandom(seed);
  const saved = [];
  let s = String(text).replace(/\{\{[\s\S]*?\}\}/g, (m) => {
    saved.push(m);
    return `${PH_OPEN}${saved.length - 1}${PH_CLOSE}`;
  });
  let guard = 0;
  let m;
  while ((m = SPIN_RE.exec(s)) && guard++ < 10000) {
    const options = m[1].split('|');
    const choice = options[Math.floor(rand() * options.length)];
    s = s.slice(0, m.index) + choice + s.slice(m.index + m[0].length);
  }
  return s.replace(new RegExp(`${PH_OPEN}(\\d+)${PH_CLOSE}`, 'g'), (_, i) => saved[Number(i)]);
}

/**
 * Render a template.
 * @param {string} tpl
 * @param {object} ctx
 *   vars:    { key: value }  data + system variables (lowercase keys)
 *   content: { key: fragment } trusted content fragments (lowercase keys)
 *   raw:     Set|array of var keys whose values are already HTML (not escaped)
 *   format:  'html' | 'text'
 *   seed:    string|number spintax seed
 * @returns {{ output: string, missing: string[] }}
 */
function render(tpl, ctx = {}) {
  const format = ctx.format === 'html' ? 'html' : 'text';
  const vars = ctx.vars || {};
  const content = ctx.content || {};
  const raw = new Set(ctx.raw || []);
  const missing = new Set();

  let s = protectEscapes(String(tpl || ''));

  // 1. content fields
  s = s.replace(VAR_RE, (...m) => {
    const key = normKey(m[1]);
    if (!(key in content)) return m[0];
    const fb = fallbackOf(m);
    let val = content[key];
    if (isEmpty(val)) {
      if (fb !== undefined) return format === 'html' ? escapeHtml(fb) : fb;
      missing.add(key);
      return '';
    }
    val = protectEscapes(String(val));
    if (format === 'html') val = looksLikeHtml(val) ? sanitizeFragment(val) : textToHtml(val);
    return val;
  });

  // 2. conditionals (innermost first)
  const truthy = (key) => {
    const k = normKey(key);
    const v = k in vars ? vars[k] : content[k];
    return !isEmpty(v) && v !== false && v !== 0 && v !== '0';
  };
  let guard = 0;
  let m;
  while ((m = IF_RE.exec(s)) && guard++ < 1000) {
    const parts = m[2].split('{{else}}');
    const out = truthy(m[1]) ? parts[0] : (parts[1] || '');
    s = s.slice(0, m.index) + out + s.slice(m.index + m[0].length);
  }

  // 3. spintax
  s = spin(s, ctx.seed === undefined ? 0 : ctx.seed);

  // 4. variables
  s = s.replace(VAR_RE, (...mm) => {
    const key = normKey(mm[1]);
    const fb = fallbackOf(mm);
    const val = vars[key];
    if (isEmpty(val)) {
      if (fb !== undefined) return format === 'html' ? escapeHtml(fb) : fb;
      missing.add(key);
      return '';
    }
    if (format === 'html' && !raw.has(key)) return escapeHtml(String(val));
    return String(val);
  });

  return { output: restoreEscapes(s), missing: [...missing] };
}

/** List variable keys referenced in a template (for checks & variable pickers). */
function extractVariables(tpl) {
  const keys = new Set();
  const s = String(tpl || '');
  for (const m of s.matchAll(VAR_RE)) {
    keys.add(normKey(m[1]));
  }
  for (const m of s.matchAll(/\{\{#if\s+([A-Za-z_][\w.]*)\s*\}\}/g)) keys.add(normKey(m[1]));
  return [...keys];
}

/** Variables used without a fallback (these make a lead "missing" when empty). */
function requiredVariables(tpl) {
  const keys = new Set();
  for (const m of String(tpl || '').matchAll(VAR_RE)) {
    if (fallbackOf(m) === undefined) keys.add(normKey(m[1]));
  }
  return [...keys];
}

/** Basic structural validation; returns array of human-readable problems. */
function lint(tpl) {
  const problems = [];
  const s = String(tpl || '');
  const opens = (s.match(/\{\{#if\s/g) || []).length;
  const closes = (s.match(/\{\{\/if\}\}/g) || []).length;
  if (opens !== closes) problems.push(`Unbalanced {{#if}} blocks (${opens} opened, ${closes} closed).`);
  const stripped = s.replace(/\\[{}]/g, '').replace(/\{\{[\s\S]*?\}\}/g, '');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth < 0) break;
  }
  if (depth !== 0) problems.push('Unbalanced spintax braces { }. Use \\{ or \\} for literal braces.');
  return problems;
}

module.exports = { render, spin, extractVariables, requiredVariables, lint, hashSeed, seededRandom };
