'use strict';
/**
 * Branch condition evaluation (FR-BR-1..4, FR-BR-7).
 * Event-based kinds (opened, clicked, replied, reply_category) wait up to a
 * window; field/tag kinds are evaluated instantly.
 */
const { db, j } = require('../../db');
const { durationMs } = require('../../lib/schedule');

const INSTANT_KINDS = new Set(['field', 'tag']);
const RECHECK_MS = 10 * 60000;

function leadFieldValue(lead, field) {
  const key = String(field || '').trim().toLowerCase().replace(/^(custom|lead)\./, '');
  if (!key) return '';
  if (Object.prototype.hasOwnProperty.call(lead, key) && !/_json$/.test(key)) return lead[key] ?? '';
  const custom = j(lead.custom_json, {}) || {};
  const hit = Object.keys(custom).find((k) => k.toLowerCase() === key);
  return hit ? custom[hit] ?? '' : '';
}

/** Evaluate a field comparison. */
function fieldMatches(lead, cfg) {
  const v = String(leadFieldValue(lead, cfg.field) ?? '').trim().toLowerCase();
  const target = String(cfg.value ?? '').trim().toLowerCase();
  switch (cfg.op) {
    case 'equals': return v === target;
    case 'not_equals': return v !== target;
    case 'contains': return target !== '' && v.includes(target);
    case 'empty': return v === '';
    case 'not_empty':
    default: return v !== '';
  }
}

async function tracked(enrollment, cfg, type) {
  const q = db('events').where({ campaign_lead_id: enrollment.id, type });
  if (cfg.ref_node_id) q.andWhere({ node_id: cfg.ref_node_id });
  if (!cfg.count_bots) q.andWhere((w) => w.where('classification', 'human').orWhereNull('classification'));
  const events = await q.select('outbound_message_id', 'meta_json');
  if (type !== 'click' || !cfg.url_contains || !events.length) return events.length > 0;
  const needle = String(cfg.url_contains).toLowerCase();
  for (const ev of events) {
    const meta = j(ev.meta_json, {}) || {};
    if (meta.url && String(meta.url).toLowerCase().includes(needle)) return true;
    const lq = db('tracked_links').where({ outbound_message_id: ev.outbound_message_id });
    if (Number.isInteger(meta.idx)) lq.andWhere({ idx: meta.idx });
    const links = await lq.pluck('url');
    if (links.some((u) => String(u).toLowerCase().includes(needle))) return true;
  }
  return false;
}

/** Has the condition's event/predicate happened (ignoring the window)? */
async function conditionMet(enrollment, lead, cfg) {
  switch (cfg.kind) {
    case 'opened': return tracked(enrollment, cfg, 'open');
    case 'clicked': return tracked(enrollment, cfg, 'click');
    case 'replied': return !!enrollment.replied_at;
    case 'reply_category': return !!enrollment.reply_category && enrollment.reply_category === cfg.category;
    case 'tag': {
      const row = await db('lead_tags').where({ lead_id: lead.id, tag: String(cfg.tag || '').trim() }).first();
      return !!row;
    }
    case 'field': return fieldMatches(lead, cfg);
    default: return false;
  }
}

/**
 * Decide what to do at a condition node.
 * @returns {Promise<{branch:'yes'|'no'}|{waitUntil:number}>}
 */
async function evaluateCondition(enrollment, lead, cfg, t) {
  if (INSTANT_KINDS.has(cfg.kind)) return { branch: (await conditionMet(enrollment, lead, cfg)) ? 'yes' : 'no' };
  const entered = Number(enrollment.node_entered_at) || t;
  const windowEnd = entered + durationMs(cfg.window_amount, cfg.window_unit);
  const ended = t >= windowEnd;
  if (cfg.mode === 'end' && !ended) return { waitUntil: windowEnd };
  if (await conditionMet(enrollment, lead, cfg)) return { branch: 'yes' };
  if (ended) return { branch: 'no' };
  return { waitUntil: Math.min(windowEnd, t + RECHECK_MS) };
}

module.exports = { evaluateCondition, conditionMet, fieldMatches, leadFieldValue };
