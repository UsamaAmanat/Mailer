'use strict';
/**
 * Sequence graph operations (SRS §4.5/§4.6). A sequence is a rooted DAG of
 * sequence_nodes; the builder only creates trees (every insert adds a fresh
 * node downstream), so cycles are impossible by construction. Email nodes
 * carry config.step_number, maintained here by traversal order
 * (yes-branch before no-branch) after every structural change.
 */
const { db, now, j, js, insertId } = require('../../db');
const { DEFAULT_NODE_CONFIG, NODE_TYPES, ENROLLMENT_FINAL } = require('../../lib/constants');
const { stopEnrollment } = require('../../services/leadState');
const { HttpError } = require('../../web/middleware');

const SLOT_COLUMN = { next: 'next_node_id', yes: 'yes_node_id', no: 'no_node_id' };
const VARIANT_LABELS = ['A', 'B', 'C', 'D', 'E'];

/** Load all nodes of a campaign. */
function loadNodes(campaignId, trx = db) {
  return trx('sequence_nodes').where({ campaign_id: campaignId }).orderBy('position').orderBy('id');
}

/** Children of a node in traversal order. */
function childrenOf(node) {
  if (!node) return [];
  if (node.type === 'condition') return [node.yes_node_id, node.no_node_id].filter(Boolean).map(Number);
  return node.next_node_id ? [Number(node.next_node_id)] : [];
}

/**
 * Build an in-memory graph.
 * @returns {{ byId: Map<number,object>, root: object|null, parentOf: Map<number,{parentId:number,slot:string}> }}
 */
function buildGraph(nodes) {
  const byId = new Map(nodes.map((n) => [Number(n.id), n]));
  const parentOf = new Map();
  for (const n of nodes) {
    for (const slot of ['next', 'yes', 'no']) {
      const child = n[SLOT_COLUMN[slot]];
      if (child && byId.has(Number(child))) parentOf.set(Number(child), { parentId: Number(n.id), slot });
    }
  }
  const root = nodes.find((n) => Number(n.is_root) === 1) || nodes.find((n) => !parentOf.has(Number(n.id))) || null;
  return { byId, root, parentOf };
}

/** Depth-first traversal from the root (yes before no). Returns node ids, each once. */
function traverse(graph) {
  const order = [];
  const seen = new Set();
  const walk = (id) => {
    if (!id || seen.has(id) || !graph.byId.has(id)) return;
    seen.add(id);
    order.push(id);
    childrenOf(graph.byId.get(id)).forEach(walk);
  };
  if (graph.root) walk(Number(graph.root.id));
  return order;
}

/** All node ids reachable from startId (inclusive). */
function subtreeIds(graph, startId) {
  const out = new Set();
  const stack = startId ? [Number(startId)] : [];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id) || !graph.byId.has(id)) continue;
    out.add(id);
    stack.push(...childrenOf(graph.byId.get(id)));
  }
  return out;
}

/** True when the node set contains no directed cycle. */
function isAcyclic(nodes) {
  const graph = buildGraph(nodes);
  const state = new Map(); // 1 = visiting, 2 = done
  const visit = (id) => {
    if (state.get(id) === 1) return false;
    if (state.get(id) === 2) return true;
    state.set(id, 1);
    for (const c of childrenOf(graph.byId.get(id))) if (graph.byId.has(c) && !visit(c)) return false;
    state.set(id, 2);
    return true;
  };
  return [...graph.byId.keys()].every((id) => visit(id));
}

/** Recompute positions and email step numbers by traversal order. */
async function renumber(campaignId, trx = db) {
  const nodes = await loadNodes(campaignId, trx);
  const graph = buildGraph(nodes);
  const order = traverse(graph);
  let step = 0;
  for (let i = 0; i < order.length; i++) {
    const n = graph.byId.get(order[i]);
    const patch = { position: i + 1 };
    if (n.type === 'email') {
      step++;
      const cfg = j(n.config_json, {});
      if (cfg.step_number !== step) patch.config_json = js({ ...cfg, step_number: step });
    }
    await trx('sequence_nodes').where({ id: n.id }).update(patch);
  }
}

/** Create a variant row for an email node. */
async function createVariant(nodeId, { label = 'A', subject = '', body = '' } = {}, trx = db) {
  const t = now();
  return insertId('step_variants', { node_id: nodeId, label, subject, body, weight: 1, is_active: 1, created_at: t, updated_at: t }, trx);
}

/** Default config for a newly inserted node. */
function initialConfig(type, { isFirstEmail = true, bodyFormat = 'text' } = {}) {
  const cfg = structuredClone(DEFAULT_NODE_CONFIG[type] || {});
  if (type === 'email') {
    cfg.thread_mode = isFirstEmail ? 'new' : 'reply';
    cfg.body_format = bodyFormat;
  }
  return cfg;
}

/**
 * Insert a node into a slot. slot: 'root' | 'next' | 'yes' | 'no'.
 * The new node continues to whatever the slot pointed at (conditions continue via "yes").
 * @returns {Promise<number>} new node id
 */
async function insertNode(campaignId, { parentId = null, slot = 'next', type }) {
  if (!NODE_TYPES.includes(type)) throw new HttpError(422, 'Unknown step type.');
  const newId = await db.transaction(async (trx) => {
    const nodes = await loadNodes(campaignId, trx);
    const graph = buildGraph(nodes);
    let oldTarget = null;
    let parent = null;
    if (slot === 'root') {
      oldTarget = graph.root ? Number(graph.root.id) : null;
    } else {
      parent = graph.byId.get(Number(parentId));
      if (!parent) throw new HttpError(404, 'Step not found.');
      if (parent.type === 'end') throw new HttpError(422, 'Nothing can follow an End step.');
      const validSlots = parent.type === 'condition' ? ['yes', 'no'] : ['next'];
      if (!validSlots.includes(slot)) throw new HttpError(422, 'Invalid insert position.');
      oldTarget = parent[SLOT_COLUMN[slot]] ? Number(parent[SLOT_COLUMN[slot]]) : null;
    }
    if (type === 'end' && oldTarget) throw new HttpError(422, 'An End step can only be added at the end of a path.');

    const isFirstEmail = slot === 'root' || !nodes.some((n) => n.type === 'email');
    const firstEmail = nodes.filter((n) => n.type === 'email').map((n) => ({ n, cfg: j(n.config_json, {}) }))
      .sort((a, b) => (a.cfg.step_number || 99) - (b.cfg.step_number || 99))[0];
    const t = now();
    const row = {
      campaign_id: campaignId, type, config_json: js(initialConfig(type, { isFirstEmail, bodyFormat: firstEmail?.cfg.body_format || 'text' })),
      position: 0, is_root: slot === 'root' ? 1 : 0, created_at: t, updated_at: t,
      next_node_id: null, yes_node_id: null, no_node_id: null,
    };
    if (type === 'condition') row.yes_node_id = oldTarget;
    else if (type !== 'end') row.next_node_id = oldTarget;
    const id = await insertId('sequence_nodes', row, trx);
    if (slot === 'root') {
      if (oldTarget) await trx('sequence_nodes').where({ id: oldTarget }).update({ is_root: 0, updated_at: t });
    } else {
      await trx('sequence_nodes').where({ id: parent.id }).update({ [SLOT_COLUMN[slot]]: id, updated_at: t });
    }
    if (type === 'email') await createVariant(id, { label: 'A' }, trx);
    await renumber(campaignId, trx);
    return id;
  });
  return newId;
}

/** Ids removed and the successor if a node is deleted (keep = 'yes'|'no' for conditions). */
function planDelete(nodes, nodeId, keep = 'yes') {
  const graph = buildGraph(nodes);
  const node = graph.byId.get(Number(nodeId));
  if (!node) throw new HttpError(404, 'Step not found.');
  let successor = null;
  if (node.type === 'condition') successor = keep === 'no' ? node.no_node_id : node.yes_node_id;
  else if (node.type !== 'end') successor = node.next_node_id;
  successor = successor ? Number(successor) : null;
  const keepSet = successor ? subtreeIds(graph, successor) : new Set();
  const removed = [...subtreeIds(graph, Number(nodeId))].filter((id) => !keepSet.has(id));
  return { graph, node, successor, removed };
}

/** Number of non-final enrollments sitting on nodes that a delete would remove (FR-SEQ-8). */
async function affectedLeadCount(campaignId, nodeId, keep = 'yes') {
  const nodes = await loadNodes(campaignId);
  const { removed } = planDelete(nodes, nodeId, keep);
  if (!removed.length) return 0;
  const r = await db('campaign_leads').where({ campaign_id: campaignId }).whereIn('current_node_id', removed)
    .whereNotIn('status', ENROLLMENT_FINAL).count({ n: '*' }).first();
  return Number(r.n);
}

/**
 * Delete a node. Its predecessor is relinked to its successor; for conditions the
 * other branch is removed entirely. Leads on removed nodes move to the successor
 * (or complete when there is none). Queued messages for removed nodes are cancelled.
 * @returns {Promise<{removed:number[], successor:number|null, moved:number, completed:number}>}
 */
async function deleteNode(campaignId, nodeId, { keep = 'yes' } = {}) {
  const plan = await db.transaction(async (trx) => {
    const nodes = await loadNodes(campaignId, trx);
    const { graph, node, successor, removed } = planDelete(nodes, nodeId, keep);
    const t = now();
    const parentRef = graph.parentOf.get(Number(node.id));
    if (parentRef) {
      await trx('sequence_nodes').where({ id: parentRef.parentId }).update({ [SLOT_COLUMN[parentRef.slot]]: successor, updated_at: t });
    } else if (successor) {
      await trx('sequence_nodes').where({ id: successor }).update({ is_root: 1, updated_at: t });
    }
    // Detach the kept successor from the deleted node before removing it.
    await trx('sequence_nodes').where({ id: node.id }).update({ next_node_id: null, yes_node_id: null, no_node_id: null });
    if (removed.length) {
      await trx('outbound_messages').whereIn('node_id', removed).where({ status: 'queued' }).update({ status: 'cancelled', updated_at: t });
      await trx('sequence_nodes').whereIn('id', removed).del();
    }
    await renumber(campaignId, trx);
    return { successor, removed };
  });

  let moved = 0;
  let completed = 0;
  if (plan.removed.length) {
    const leads = await db('campaign_leads').where({ campaign_id: campaignId }).whereIn('current_node_id', plan.removed)
      .whereNotIn('status', ENROLLMENT_FINAL).select('id', 'status');
    for (const cl of leads) {
      if (plan.successor) {
        const live = ['pending', 'active', 'waiting'].includes(cl.status);
        await db('campaign_leads').where({ id: cl.id }).update({
          current_node_id: plan.successor, node_entered_at: now(), updated_at: now(),
          ...(live ? { status: 'active', next_run_at: now() } : {}),
        });
        moved++;
      } else if (await stopEnrollment(cl.id, 'completed', 'sequence_end')) {
        completed++;
      }
    }
  }
  return { ...plan, moved, completed };
}

/** Save node config (merged over the existing config). */
async function saveNodeConfig(node, patch) {
  const cfg = { ...j(node.config_json, {}), ...patch };
  if (node.type === 'email') cfg.step_number = j(node.config_json, {}).step_number || cfg.step_number;
  await db('sequence_nodes').where({ id: node.id }).update({ config_json: js(cfg), updated_at: now() });
  return cfg;
}

/** Add a variant (max 5) to an email node. */
async function addVariant(node) {
  const existing = await db('step_variants').where({ node_id: node.id }).select('label', 'subject');
  if (existing.length >= VARIANT_LABELS.length) throw new HttpError(422, 'An email step can have at most 5 variants.');
  const used = new Set(existing.map((v) => v.label));
  const label = VARIANT_LABELS.find((l) => !used.has(l));
  return createVariant(node.id, { label, subject: existing[0]?.subject || '' });
}

/** Update a variant; refuses to deactivate the last active variant. */
async function saveVariant(variant, { subject, body, weight, isActive }) {
  if (!isActive && variant.is_active) {
    const r = await db('step_variants').where({ node_id: variant.node_id, is_active: 1 }).whereNot({ id: variant.id }).count({ n: '*' }).first();
    if (Number(r.n) === 0) throw new HttpError(422, 'At least one variant must stay active.');
  }
  await db('step_variants').where({ id: variant.id }).update({
    subject: subject ?? '', body: body ?? '', weight: Math.min(100, Math.max(1, Number(weight) || 1)),
    is_active: isActive ? 1 : 0, updated_at: now(),
  });
}

/** Delete a variant (not the last one). */
async function deleteVariant(variant) {
  const r = await db('step_variants').where({ node_id: variant.node_id }).count({ n: '*' }).first();
  if (Number(r.n) <= 1) throw new HttpError(422, 'An email step needs at least one variant.');
  await db('step_variants').where({ id: variant.id }).del();
  const active = await db('step_variants').where({ node_id: variant.node_id, is_active: 1 }).first();
  if (!active) await db('step_variants').where({ node_id: variant.node_id }).orderBy('id').limit(1).update({ is_active: 1 });
}

/** Copy all nodes & variants of one campaign into another (ids remapped). */
async function copySequence(fromCampaignId, toCampaignId, trx) {
  const nodes = await loadNodes(fromCampaignId, trx);
  const map = new Map();
  const t = now();
  for (const n of nodes) {
    const id = await insertId('sequence_nodes', {
      campaign_id: toCampaignId, type: n.type, name: n.name, config_json: n.config_json, position: n.position,
      is_root: n.is_root, created_at: t, updated_at: t,
    }, trx);
    map.set(Number(n.id), id);
  }
  for (const n of nodes) {
    const remap = (v) => (v && map.has(Number(v)) ? map.get(Number(v)) : null);
    await trx('sequence_nodes').where({ id: map.get(Number(n.id)) }).update({
      next_node_id: remap(n.next_node_id), yes_node_id: remap(n.yes_node_id), no_node_id: remap(n.no_node_id),
    });
  }
  const variants = nodes.length ? await trx('step_variants').whereIn('node_id', nodes.map((n) => n.id)) : [];
  for (const v of variants) {
    await insertId('step_variants', {
      node_id: map.get(Number(v.node_id)), label: v.label, subject: v.subject, body: v.body, weight: v.weight,
      is_active: v.is_active, is_winner: 0, created_at: t, updated_at: t,
    }, trx);
  }
  return map;
}

/** Ordered email nodes with parsed config: [{ node, cfg }]. */
async function emailSteps(campaignId) {
  const nodes = await loadNodes(campaignId);
  const graph = buildGraph(nodes);
  return traverse(graph).map((id) => graph.byId.get(id)).filter((n) => n.type === 'email')
    .map((n) => ({ node: n, cfg: j(n.config_json, {}) }));
}

module.exports = {
  SLOT_COLUMN, VARIANT_LABELS, loadNodes, buildGraph, traverse, subtreeIds, isAcyclic, renumber, childrenOf,
  createVariant, insertNode, planDelete, affectedLeadCount, deleteNode, saveNodeConfig, addVariant, saveVariant,
  deleteVariant, copySequence, emailSteps,
};
