'use strict';
/**
 * A/B variant assignment (FR-AB-2) and automatic winner selection (FR-AB-5).
 */
const { db, now, j, js } = require('../../db');
const { POSITIVE_CATEGORIES } = require('../../lib/constants');
const { campaignSettings } = require('../../services/campaignSettings');
const { audit } = require('../../services/audit');
const log = require('../../lib/logger')('engine:ab');

/** Weighted random pick among items with a numeric `weight`. */
function weightedPick(items, rand = Math.random) {
  const total = items.reduce((s, v) => s + Math.max(0, Number(v.weight) || 0), 0);
  if (total <= 0) return items[Math.floor(rand() * items.length)];
  let r = rand() * total;
  for (const v of items) {
    r -= Math.max(0, Number(v.weight) || 0);
    if (r < 0) return v;
  }
  return items[items.length - 1];
}

/**
 * Choose the variant for an enrollment at an email node. The choice is sticky
 * (campaign_leads.variant_json) unless the stored variant no longer exists.
 * @param {object} enrollment campaign_leads row
 * @param {object} node sequence node
 * @param {object[]} variants step_variants rows of the node
 * @returns {Promise<object|null>} chosen variant row
 */
async function assignVariant(enrollment, node, variants, rand = Math.random) {
  const map = j(enrollment.variant_json, {}) || {};
  const prev = map[node.id];
  if (prev) {
    const v = variants.find((x) => Number(x.id) === Number(prev));
    if (v) return v;
  }
  const winner = variants.find((v) => Number(v.is_winner) && Number(v.is_active));
  const active = variants.filter((v) => Number(v.is_active));
  const pool = winner ? [winner] : active.length ? active : variants;
  if (!pool.length) return null;
  const chosen = weightedPick(pool, rand);
  map[node.id] = Number(chosen.id);
  enrollment.variant_json = js(map);
  await db('campaign_leads').where({ id: enrollment.id }).update({ variant_json: enrollment.variant_json, updated_at: now() });
  return chosen;
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf). */
function normCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/**
 * One-sided two-proportion z-test confidence that p1 > p2.
 * @returns {number} confidence in [0,1]
 */
function twoProportionConfidence(s1, n1, s2, n2) {
  if (!n1 || !n2) return 0;
  const p1 = s1 / n1;
  const p2 = s2 / n2;
  const p = (s1 + s2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (se === 0) return p1 > p2 ? 1 : 0.5;
  return normCdf((p1 - p2) / se);
}

/** Per-variant delivered/success counts for a node and metric. */
async function variantStats(nodeId, metric) {
  const rows = await db('outbound_messages as o')
    .leftJoin('campaign_leads as cl', 'cl.id', 'o.campaign_lead_id')
    .where({ 'o.node_id': nodeId, 'o.kind': 'campaign', 'o.status': 'sent' }).whereNull('o.bounce_type')
    .select('o.variant_id', 'o.clicked_at', 'cl.replied_at', 'cl.reply_category');
  const stats = new Map();
  for (const r of rows) {
    const id = Number(r.variant_id);
    const s = stats.get(id) || { delivered: 0, success: 0 };
    s.delivered++;
    if (metric === 'click_rate' && r.clicked_at) s.success++;
    else if (metric === 'positive_rate' && POSITIVE_CATEGORIES.includes(r.reply_category)) s.success++;
    else if (metric === 'reply_rate' && r.replied_at) s.success++;
    stats.set(id, s);
  }
  return stats;
}

/**
 * Decide a winner for one node, if the auto-winner rules are satisfied.
 * @returns {Promise<{winnerId:number, reason:string}|null>}
 */
async function evaluateNode(node, cfg) {
  const variants = (await db('step_variants').where({ node_id: node.id, is_active: 1 })).map((v) => ({ ...v, id: Number(v.id) }));
  if (variants.length < 2 || variants.some((v) => Number(v.is_winner))) return null;
  const metric = ['reply_rate', 'positive_rate', 'click_rate'].includes(cfg.metric) ? cfg.metric : 'reply_rate';
  const stats = await variantStats(node.id, metric);
  const ranked = variants.map((v) => ({ id: v.id, ...(stats.get(v.id) || { delivered: 0, success: 0 }) }))
    .map((v) => ({ ...v, rate: v.delivered ? v.success / v.delivered : 0 }))
    .sort((a, b) => b.rate - a.rate);
  const minSample = Number(cfg.min_sample) || 100;
  const maxSample = Number(cfg.max_sample) || 0;
  if (ranked.some((v) => v.delivered < minSample)) return null;
  const [best, second] = ranked;
  const confidence = twoProportionConfidence(best.success, best.delivered, second.success, second.delivered);
  if (confidence >= (Number(cfg.confidence) || 0.9)) {
    return { winnerId: best.id, reason: `${metric} ${(best.rate * 100).toFixed(1)}% vs ${(second.rate * 100).toFixed(1)}% (confidence ${(confidence * 100).toFixed(1)}%)` };
  }
  if (maxSample && ranked.every((v) => v.delivered >= maxSample)) {
    return { winnerId: best.id, reason: `max sample reached; leader by ${metric} (confidence ${(confidence * 100).toFixed(1)}%)` };
  }
  return null;
}

/** Promote a winner: mark it, pause the others, log the decision. */
async function promoteWinner(node, winnerId, reason) {
  await db.transaction(async (trx) => {
    await trx('step_variants').where({ node_id: node.id, id: winnerId }).update({ is_winner: 1, is_active: 1, updated_at: now() });
    await trx('step_variants').where({ node_id: node.id }).whereNot({ id: winnerId }).update({ is_active: 0, updated_at: now() });
  });
  await audit(null, 'ab.winner_selected', { entity: 'sequence_node', entityId: node.id, meta: { campaign_id: node.campaign_id, variant_id: winnerId, reason } });
  log.info({ nodeId: node.id, winnerId, reason }, 'A/B winner promoted');
}

/** Evaluate all active campaigns with auto-winner enabled. Returns number of winners promoted. */
async function runAutoWinner({ deadline = Infinity } = {}) {
  let promoted = 0;
  const campaigns = await db('campaigns').where({ status: 'active' });
  for (const c of campaigns) {
    if (now() >= deadline) break;
    const cfg = campaignSettings(c).ab_auto_winner;
    if (!cfg || !cfg.enabled) continue;
    const nodes = await db('sequence_nodes').where({ campaign_id: c.id, type: 'email' });
    for (const n of nodes) {
      const decision = await evaluateNode(n, cfg);
      if (decision) {
        await promoteWinner(n, decision.winnerId, decision.reason);
        promoted++;
      }
    }
  }
  return promoted;
}

module.exports = { weightedPick, assignVariant, normCdf, twoProportionConfidence, variantStats, evaluateNode, runAutoWinner };
