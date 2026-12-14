'use strict';
/**
 * Content checks for the variant editor (FR-TPL-12) and template lint.
 * Returns human-readable warnings; nothing here blocks saving.
 */
const { lint } = require('../../lib/template');
const { looksLikeHtml } = require('../../lib/html');

const SPAM_PHRASES = [
  '100% free', 'act now', 'apply now', 'as seen on', 'buy now', 'call now', 'cash bonus', 'click here', 'click below',
  'congratulations', 'dear friend', 'double your', 'earn money', 'extra income', 'free gift', 'free trial', 'guaranteed',
  'increase sales', 'limited time', 'lowest price', 'make money', 'no obligation', 'no risk', 'once in a lifetime',
  'order now', 'risk-free', 'risk free', 'special promotion', 'urgent', 'winner', 'you have been selected', '!!!', '$$$',
  'best price', 'cheap', 'credit card', 'deal ending', 'exclusive deal', 'get paid', 'incredible deal', 'million dollars',
  'miracle', 'no catch', 'no cost', 'not spam', 'offer expires', 'promise you', 'pure profit', 'satisfaction guaranteed',
];

const SHORTENERS = ['bit.ly', 'tinyurl.com', 'goo.gl', 't.co', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'shorturl.at', 'tiny.cc', 'rb.gy'];

const OPT_OUT_RE = /\{\{\s*unsubscribe_(link|url)\b|unsubscribe|opt[- ]?out|reply\s+["'“]?(no|stop|remove)|don'?t want to hear|not interested[^.]{0,40}let me know/i;

/** Does a body contain an unsubscribe link or opt-out wording (FR-UNS-4)? */
function hasOptOut(body) {
  return OPT_OUT_RE.test(String(body || ''));
}

function countLinks(body) {
  const s = String(body || '');
  const hrefs = s.match(/href\s*=\s*["']https?:\/\/[^"']+/gi) || [];
  if (hrefs.length) return hrefs.length;
  return (s.match(/https?:\/\/[^\s<>"')]+/gi) || []).length;
}

/**
 * Check a subject/body pair.
 * @returns {{ errors: string[], warnings: string[] }}
 */
function checkContent({ subject = '', body = '', format = 'text', requireOptOut = false, isFollowup = false }) {
  const errors = [...lint(subject).map((p) => `Subject: ${p}`), ...lint(body).map((p) => `Body: ${p}`)];
  const warnings = [];
  const text = `${subject}\n${body}`.toLowerCase();
  const spam = SPAM_PHRASES.filter((p) => text.includes(p));
  if (spam.length) warnings.push(`Spam-trigger phrases: ${spam.slice(0, 6).map((p) => `“${p}”`).join(', ')}${spam.length > 6 ? '…' : ''}`);
  const links = countLinks(body);
  if (links > 3) warnings.push(`${links} links — more than 3 links hurts cold-email deliverability.`);
  const shortened = SHORTENERS.filter((d) => text.includes(`${d}/`));
  if (shortened.length) warnings.push(`URL shorteners (${shortened.join(', ')}) are heavily filtered — use full links.`);
  if (format === 'html' && looksLikeHtml(body)) {
    const plain = body.replace(/<img[^>]*>/gi, '').replace(/<[^>]+>/g, '').replace(/\{\{[^}]*\}\}/g, '').trim();
    if (/<img\b/i.test(body) && plain.length < 40) warnings.push('Mostly image content — image-only emails often land in spam.');
  }
  if (/[A-Z]{6,}/.test(subject) && subject === subject.toUpperCase() && subject.length > 8) warnings.push('Subject is all caps.');
  if (subject.length > 80) warnings.push('Subject is long (over 80 characters).');
  if (requireOptOut && !isFollowup && body.trim() && !hasOptOut(body)) {
    warnings.push('No unsubscribe link or opt-out wording — add {{unsubscribe_link}} or a line like “Reply ‘no’ and I won’t follow up”.');
  }
  return { errors, warnings };
}

module.exports = { checkContent, hasOptOut, countLinks, SPAM_PHRASES };
