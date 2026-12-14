'use strict';
/**
 * Rule-based reply categorization (FR-CAT-2/3). Free, deterministic, editable.
 *
 * Shape (stored in settings key `category_rules`, edited by Settings):
 *   {
 *     threshold: 0..100,               // below -> 'uncategorized' (needs review)
 *     rules: [{ category, phrases: [string], weight: 0..100, negatable?: bool }],
 *     custom_categories: [{ key, label, color }]
 *   }
 * Rules for custom categories simply use the custom key as `category`.
 */

const DEFAULT_CATEGORY_RULES = {
  threshold: 60,
  rules: [
    {
      category: 'unsubscribe',
      weight: 100,
      negatable: false,
      phrases: [
        'unsubscribe', 'remove me', 'take me off', 'stop emailing', 'stop contacting', 'stop sending', 'do not contact',
        "don't contact", 'dont contact', 'do not email', "don't email", 'opt out', 'opt-out', 'remove my email',
        'remove my address', 'no more emails', 'take me off your list', 'off your list', 'gdpr',
      ],
    },
    {
      category: 'not_interested',
      weight: 90,
      negatable: false,
      phrases: [
        'not interested', 'no interest', 'no thanks', 'no thank you', 'not a fit', 'not a good fit', "we're good",
        'we are good', 'not for us', 'pass on this', "we'll pass", 'we will pass', 'not looking', 'no need',
        'not needed', 'already have a', 'already using', 'already work with', 'not relevant', 'not something we',
        'kein interesse', 'pas intéressé', 'pas interesse', 'no estamos interesados', 'no me interesa',
      ],
    },
    {
      category: 'meeting',
      weight: 80,
      negatable: true,
      phrases: [
        'book a call', 'schedule a call', 'set up a call', 'setup a call', 'hop on a call', 'jump on a call', 'quick call',
        'a call next', 'calendar invite', 'send an invite', 'send me an invite', 'send me a link', 'calendly', 'cal.com',
        'what time works', 'what times work', 'works for me', 'free on', 'available on', 'my availability',
        "let's meet", 'lets meet', 'meet next', 'zoom call', 'google meet', 'teams call', 'book a time', 'grab time',
        'find a time', 'schedule a demo', 'book a demo', 'set up a demo',
      ],
    },
    {
      category: 'not_now',
      weight: 75,
      negatable: false,
      phrases: [
        'not right now', 'not now', 'maybe later', 'later this year', 'next quarter', 'next year', 'reach out in',
        'circle back', 'check back', 'follow up in', 'touch base in', 'not at this time', 'bad timing', 'in a few months',
        'after the holidays', 'early next year', 'revisit', 'not a priority', 'no budget',
      ],
    },
    {
      category: 'wrong_person',
      weight: 75,
      negatable: false,
      phrases: [
        'not the right person', 'wrong person', 'you should contact', 'you should reach out', 'should reach out to',
        'better to reach', "i've cc'd", 'i have cc', "cc'ing", 'ccing', 'looping in', 'forwarding to', 'forwarded to',
        'forwarded this to', 'best person', 'right person is', 'handles this', 'in charge of', 'responsible for this',
        'not my department', 'not my area',
      ],
    },
    {
      category: 'interested',
      weight: 70,
      negatable: true,
      phrases: [
        'interested', 'sounds good', 'sounds great', 'sounds interesting', 'tell me more', 'more info', 'more information',
        'send more', 'send me more', 'send over', "let's talk", 'lets talk', 'happy to chat', 'happy to talk', 'keen to',
        'pricing', 'how much', 'what does it cost', 'how does it work', 'love to learn', 'would like to know',
        'curious', 'yes please', 'count me in', 'share more', 'learn more', 'open to', 'worth a chat', 'intrigued',
      ],
    },
  ],
  custom_categories: [],
};

const NEGATION_RE = /\b(not|no|never|don'?t|doesn'?t|isn'?t|aren'?t|won'?t|wouldn'?t|nor|without|hardly|neither)\b[\w\s',]{0,20}$/;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** Count non-negated phrase occurrences of a rule in normalized text. */
function countMatches(norm, rule) {
  let hits = 0;
  for (const phrase of rule.phrases || []) {
    const p = String(phrase || '').toLowerCase().trim();
    if (!p) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(p)}(?=$|[^\\p{L}\\p{N}])`, 'gu');
    let m;
    while ((m = re.exec(norm))) {
      const start = m.index + m[1].length;
      if (rule.negatable !== false) {
        const before = norm.slice(Math.max(0, start - 30), start);
        if (NEGATION_RE.test(before)) continue;
      }
      hits++;
    }
  }
  return hits;
}

/**
 * Categorize reply text (quotes/signatures should already be stripped).
 * @param {string} text
 * @param {object} [rules] category rules (defaults to DEFAULT_CATEGORY_RULES)
 * @returns {{ category: string, confidence: number, scores: object }}
 */
function classifyReplyText(text, rules = DEFAULT_CATEGORY_RULES) {
  const cfg = rules && Array.isArray(rules.rules) ? rules : DEFAULT_CATEGORY_RULES;
  const threshold = Number.isFinite(Number(cfg.threshold)) ? Number(cfg.threshold) : 60;
  const norm = normalize(text);
  const scores = {};
  if (!norm) return { category: 'uncategorized', confidence: 0, scores };
  for (const rule of cfg.rules) {
    const hits = countMatches(norm, rule);
    if (!hits) continue;
    const weight = Math.max(0, Math.min(100, Number(rule.weight) || 0));
    const score = Math.min(100, Math.round(weight * (1 + 0.15 * (hits - 1))));
    scores[rule.category] = Math.max(scores[rule.category] || 0, score);
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { category: 'uncategorized', confidence: 0, scores };
  let [category, confidence] = ranked[0];
  // Close competition between different intents lowers confidence.
  if (ranked[1] && ranked[0][1] - ranked[1][1] < 10 && ranked[0][0] !== 'unsubscribe') confidence = Math.max(0, confidence - 15);
  if (confidence < threshold) return { category: 'uncategorized', confidence, scores };
  return { category, confidence, scores };
}

module.exports = { DEFAULT_CATEGORY_RULES, classifyReplyText, normalize };
