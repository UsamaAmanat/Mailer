'use strict';
/** HTML helpers: escaping, text<->html conversion, sanitizing. */
const sanitizeHtml = require('sanitize-html');

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

function looksLikeHtml(s) {
  return /<\/?(p|div|br|span|a|b|strong|i|em|ul|ol|li|table|h[1-6]|img|blockquote|font)\b[^>]*>/i.test(String(s || ''));
}

/** Plain text -> simple HTML (escape + line breaks + autolink). */
function textToHtml(text) {
  const esc = escapeHtml(String(text ?? ''));
  const linked = esc.replace(/\b(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1">$1</a>');
  return linked.replace(/\r\n|\r|\n/g, '<br>\n');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML -> readable plain text (for text/plain alternatives and snippets). */
function htmlToText(html) {
  let s = String(html ?? '');
  s = s.replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
    const txt = inner.replace(/<[^>]+>/g, '').trim();
    if (!txt) return href;
    if (href.startsWith('mailto:') || txt === href || decodeEntities(txt) === href) return txt;
    return `${txt} (${href})`;
  });
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|blockquote|table)>/gi, '\n');
  s = s.replace(/<li[^>]*>/gi, '- ');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** Sanitize a trusted-but-imported HTML fragment for outgoing email. */
function sanitizeFragment(html) {
  return sanitizeHtml(String(html ?? ''), {
    allowedTags: ['p', 'div', 'br', 'span', 'a', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'img', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr', 'font', 'small', 'sup', 'sub'],
    allowedAttributes: { a: ['href', 'title', 'target'], img: ['src', 'alt', 'width', 'height', 'style'], '*': ['style', 'align'], font: ['color', 'face', 'size'], td: ['colspan', 'rowspan', 'style', 'align', 'valign'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  });
}

/**
 * Sanitize inbound (untrusted) email HTML for display in the inbox (FR-UBX-8).
 * Remote images are removed unless allowImages = true.
 */
function sanitizeInbound(html, { allowImages = false } = {}) {
  return sanitizeHtml(String(html ?? ''), {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'font', 'center', 'span', 'style']).filter((t) => t !== 'style'),
    allowedAttributes: {
      a: ['href', 'title'],
      img: allowImages ? ['src', 'alt', 'width', 'height'] : ['alt', 'width', 'height'],
      '*': ['style', 'align', 'dir'],
      font: ['color', 'face', 'size'],
      td: ['colspan', 'rowspan', 'align', 'valign', 'style'],
      th: ['colspan', 'rowspan', 'align', 'valign', 'style'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'cid', 'data'],
    allowedSchemesByTag: { img: allowImages ? ['http', 'https', 'data', 'cid'] : [] },
    transformTags: {
      a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' } }),
    },
  });
}

/** Short single-line preview of a text. */
function snippet(text, len = 140) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > len ? s.slice(0, len - 1) + '…' : s;
}

module.exports = { escapeHtml, looksLikeHtml, textToHtml, htmlToText, decodeEntities, sanitizeFragment, sanitizeInbound, snippet };
