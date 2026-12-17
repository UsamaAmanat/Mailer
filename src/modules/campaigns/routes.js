'use strict';
/**
 * Campaign routes (mounted at /campaigns).
 *
 *   GET  /                       list (status tabs, search, stats)
 *   GET  /new  POST /            create draft
 *   GET  /:id                    overview          GET /:id/sequence  builder
 *   GET  /:id/activity           who opened / clicked / replied / bounced / unsubscribed (?type=)
 *   GET  /:id/leads              enrollments       POST /:id/leads/add, /:id/leads/action
 *   GET|POST /:id/schedule | /:id/mailboxes | /:id/settings
 *   GET|POST /:id/launch         checklist + launch
 *   POST /:id/(pause|resume|archive|unarchive|duplicate|delete)
 *   POST /:id/nodes              insert node      POST /:id/nodes/:nodeId (save) | /delete | /variants
 *   POST /:id/variants/:variantId (save) | /delete
 *   GET  /:id/preview            preview partial  GET /:id/preview/frame  sandboxed HTML
 *   POST /:id/test-send
 */
const express = require('express');
const { z } = require('zod');
const { db, now } = require('../../db');
const { CATEGORIES, ENROLLMENT_STATUS, ENROLLMENT_FINAL, STATUS_COLORS } = require('../../lib/constants');
const { validZone } = require('../../lib/schedule');
const { normalizeEmail } = require('../../lib/email');
const { escapeHtml } = require('../../lib/html');
const { campaignSettings, nodeConfig } = require('../../services/campaignSettings');
const access = require('../../services/access');
const { audit } = require('../../services/audit');
const { enrollLeads, startNote } = require('../../services/enrollment');
const { paginate } = require('../../services/paginate');
const { prepareRenderContext, renderMessage, STANDARD_FIELDS } = require('../../services/render');
const { HttpError, flash, validate, idParam } = require('../../web/middleware');
const seq = require('./sequence');
const stats = require('./stats');
const svc = require('./service');
const { checkContent } = require('./checks');

const router = express.Router();
const STYLES = ['/public/css/campaigns.css'];
const SCRIPTS = ['/public/js/campaigns.js'];
const LIST_TABS = ['active', 'draft', 'paused', 'completed', 'archived'];
const SYSTEM_VARIABLES = ['sender_name', 'sender_first_name', 'sender_email', 'signature', 'unsubscribe_link', 'unsubscribe_url', 'day_of_week', 'greeting_time', 'company_name', 'company_address'];

// ------------------------------------------------------------------ helpers
const bool = (v) => v === 'on' || v === '1' || v === 'true' || v === true;
const arr = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);
function int(v, def, min = 0, max = 1e9) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
const isHtmx = (req) => req.get('HX-Request') === 'true';

function toastHeader(res, message, type = 'success') {
  res.set('HX-Trigger', JSON.stringify({ toast: { message, type } }));
}

/** Load the campaign from :id and check permissions. */
async function loadCampaign(req, { write = false } = {}) {
  const campaign = await db('campaigns').where({ id: idParam(req) }).first();
  if (!campaign || !access.canViewCampaign(req.user, campaign)) throw new HttpError(404, 'Campaign not found.');
  if (write && !access.canEditCampaign(req.user, campaign)) throw new HttpError(403, 'You cannot edit this campaign.');
  return campaign;
}

async function headerData(req, campaign) {
  const [owner, leadCount] = await Promise.all([
    campaign.owner_user_id ? db('users').where({ id: campaign.owner_user_id }).first('id', 'name', 'email') : null,
    db('campaign_leads').where({ campaign_id: campaign.id }).count({ n: '*' }).first(),
  ]);
  return {
    campaign, settings: campaignSettings(campaign), owner, leadCount: Number(leadCount.n),
    canEdit: access.canEditCampaign(req.user, campaign), styles: STYLES, scripts: SCRIPTS,
  };
}

function backToSequence(res, campaignId, nodeId) {
  return res.redirect(`/campaigns/${campaignId}/sequence${nodeId ? `#node-${nodeId}` : ''}`);
}

// ------------------------------------------------------------------ list & create
router.get('/', async (req, res) => {
  const tab = LIST_TABS.includes(req.query.status) ? req.query.status : (req.query.status === 'all' ? 'all' : 'active');
  const q = String(req.query.q || '').trim();
  const base = access.scopeCampaigns(db('campaigns'), req.user);
  const countRows = await base.clone().groupBy('status').select('status').count({ n: '*' });
  const counts = Object.fromEntries(countRows.map((r) => [r.status, Number(r.n)]));
  counts.active = (counts.active || 0) + (counts.scheduled || 0);
  const total = countRows.reduce((a, r) => a + Number(r.n), 0);

  const query = base.clone().leftJoin('users as u', 'u.id', 'campaigns.owner_user_id')
    .select('campaigns.*', 'u.name as owner_name', 'u.email as owner_email').orderBy('campaigns.updated_at', 'desc');
  if (tab === 'active') query.whereIn('campaigns.status', ['active', 'scheduled']);
  else if (tab !== 'all') query.where('campaigns.status', tab);
  if (q) query.whereRaw('LOWER(campaigns.name) LIKE ?', [`%${q.toLowerCase()}%`]);
  const page = await paginate(query, { page: req.query.page, perPage: 25 });
  const rowStats = await stats.listStats(page.rows.map((r) => r.id));
  res.page('campaigns/index', { title: 'Campaigns', tab, q, counts, total, page, rowStats, styles: STYLES });
});

router.get('/new', (req, res) => {
  if (!access.canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  res.page('campaigns/new', { title: 'New campaign', form: {}, styles: STYLES });
});

router.post('/', async (req, res) => {
  if (!access.canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  const d = validate(z.object({
    name: z.string().trim().min(1, 'Name is required').max(191),
    description: z.string().trim().max(2000).optional().default(''),
  }), req.body);
  const id = await svc.createCampaign({ ...d, userId: req.user.id });
  await audit(req, 'campaign.create', { entity: 'campaign', entityId: id });
  flash(req, 'success', 'Campaign created. Write your first email.');
  res.redirect(`/campaigns/${id}/sequence`);
});

// ------------------------------------------------------------------ overview
router.get('/:id', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const [ov, series, forecast, tracking] = await Promise.all([
    stats.overview(campaign.id),
    stats.dailySeries(campaign.id, 14, hd.settings.timezone),
    stats.forecast(campaign.id),
    stats.trackingState(campaign.id, hd.settings),
  ]);
  const chart = {
    type: 'line',
    data: {
      labels: series.map((s) => s.day.slice(5)),
      datasets: [
        { label: 'Sent', data: series.map((s) => s.sent), colorVar: '--primary' },
        { label: 'Opens', data: series.map((s) => s.opens), colorVar: '--blue' },
        { label: 'Replies', data: series.map((s) => s.replies), colorVar: '--teal' },
      ],
    },
  };
  res.page('campaigns/overview', { ...hd, title: campaign.name, tabKey: 'overview', ov, chart, forecast, tracking, statusColors: STATUS_COLORS, charts: true });
});

// ------------------------------------------------------------------ activity: who opened, clicked, replied, bounced, unsubscribed
router.get('/:id/activity', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const type = stats.ACTIVITY_TYPES.includes(req.query.type) ? req.query.type : 'opened';
  const q = String(req.query.q || '').trim();
  const [ov, list, tracking] = await Promise.all([
    stats.overview(campaign.id),
    stats.activity(campaign.id, type, { q, page: req.query.page, perPage: 50 }),
    stats.trackingState(campaign.id, hd.settings),
  ]);
  res.page('campaigns/activity', { ...hd, title: `${campaign.name} · Activity`, tabKey: 'activity', ov, type, q, list, tracking });
});

// ------------------------------------------------------------------ sequence builder
/** Everything the builder views need, for the whole campaign. */
async function builderContext(req, campaign) {
  const settings = campaignSettings(campaign);
  const nodes = await seq.loadNodes(campaign.id);
  const graph = seq.buildGraph(nodes);
  const emailNodes = nodes.filter((n) => n.type === 'email');
  const variants = emailNodes.length ? await db('step_variants').whereIn('node_id', emailNodes.map((n) => n.id)).orderBy('label') : [];
  const [vStats, counts, leadFields, templates, otherCampaigns] = await Promise.all([
    stats.variantStats(emailNodes.map((n) => n.id)),
    stats.nodeCounts(campaign.id, nodes),
    db('lead_fields').orderBy('kind').orderBy('label').select('key', 'label', 'kind'),
    templatesFor(req.user, 'email'),
    access.scopeCampaigns(db('campaigns'), req.user).whereNot({ id: campaign.id }).whereNot({ status: 'archived' }).orderBy('name').select('id', 'name'),
  ]);
  const variantsByNode = {};
  for (const v of variants) (variantsByNode[v.node_id] = variantsByNode[v.node_id] || []).push(v);
  const cfgs = Object.fromEntries(nodes.map((n) => [n.id, nodeConfig(n)]));
  const verdicts = {};
  const checks = {};
  for (const n of emailNodes) {
    const vs = variantsByNode[n.id] || [];
    verdicts[n.id] = stats.abVerdict(vs.filter((v) => v.is_active), vStats, settings.ab_auto_winner?.confidence || 0.9);
    for (const v of vs) {
      checks[v.id] = checkContent({
        subject: v.subject || '', body: v.body || '', format: cfgs[n.id].body_format,
        requireOptOut: settings.unsubscribe_required, isFollowup: cfgs[n.id].step_number > 1,
      });
    }
  }
  // Leads affected by deleting each node (FR-SEQ-8).
  const affected = {};
  for (const n of nodes) {
    const keepYes = seq.planDelete(nodes, n.id, 'yes').removed.reduce((a, id) => a + (counts.atNode[id] || 0), 0);
    const keepNo = n.type === 'condition' ? seq.planDelete(nodes, n.id, 'no').removed.reduce((a, id) => a + (counts.atNode[id] || 0), 0) : 0;
    affected[n.id] = { yes: keepYes, no: keepNo };
  }
  const emailSteps = seq.traverse(graph).map((id) => graph.byId.get(id)).filter((n) => n.type === 'email')
    .map((n) => ({ id: n.id, step: cfgs[n.id].step_number }));
  const variables = {
    standard: [...STANDARD_FIELDS, 'full_name', 'domain'],
    custom: leadFields.filter((f) => f.kind !== 'content'),
    content: leadFields.filter((f) => f.kind === 'content'),
    system: SYSTEM_VARIABLES,
  };
  return {
    campaign, settings, nodes, graph, root: graph.root, cfgs, variantsByNode, vStats, verdicts, checks, counts, affected,
    emailSteps, variables, templates, otherCampaigns, categories: CATEGORIES,
    canEdit: access.canEditCampaign(req.user, campaign), isLive: ['active', 'scheduled'].includes(campaign.status),
    activeVariant: {},
  };
}

async function templatesFor(user, kind) {
  const q = db('templates').where({ kind }).orderBy('name').select('id', 'name', 'subject', 'body', 'body_format');
  if (!access.isAdmin(user)) q.where((w) => w.where({ user_id: user.id }).orWhere({ is_shared: 1 }));
  return q;
}

router.get('/:id/sequence', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const ctx = await builderContext(req, campaign);
  res.page('campaigns/sequence', { ...hd, title: `${campaign.name} · Sequence`, tabKey: 'sequence', ctx, wide: true });
});

/** Re-render one node card for htmx or redirect for plain forms. */
async function respondNode(req, res, campaign, nodeId, message, activeVariantId) {
  if (!isHtmx(req)) {
    flash(req, 'success', message);
    return backToSequence(res, campaign.id, nodeId);
  }
  const ctx = await builderContext(req, campaign);
  const node = ctx.graph.byId.get(Number(nodeId));
  if (!node) return res.send('');
  if (activeVariantId) ctx.activeVariant[nodeId] = Number(activeVariantId);
  toastHeader(res, message);
  return res.partial('campaigns/_node', { ctx, node });
}

router.post('/:id/nodes', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const d = validate(z.object({
    type: z.enum(['email', 'wait', 'condition', 'action', 'end']),
    slot: z.enum(['root', 'next', 'yes', 'no']).default('next'),
    parent_id: z.coerce.number().int().positive().optional(),
  }), req.body);
  const id = await seq.insertNode(campaign.id, { parentId: d.parent_id, slot: d.slot, type: d.type });
  await db('campaigns').where({ id: campaign.id }).update({ updated_at: now() });
  flash(req, 'success', `${d.type === 'email' ? 'Email' : d.type.charAt(0).toUpperCase() + d.type.slice(1)} step added.`);
  backToSequence(res, campaign.id, id);
});

async function loadNode(campaign, nodeId) {
  const node = await db('sequence_nodes').where({ id: nodeId, campaign_id: campaign.id }).first();
  if (!node) throw new HttpError(404, 'Step not found.');
  return node;
}

/** Parse node config form fields by node type. */
function parseNodeConfig(node, body) {
  if (node.type === 'email') {
    const tri = (v) => (v === 'on' ? true : v === 'off' ? false : null);
    return {
      body_format: body.body_format === 'html' ? 'html' : 'text',
      thread_mode: body.thread_mode === 'reply' ? 'reply' : 'new',
      track_opens: tri(body.track_opens),
      track_clicks: tri(body.track_clicks),
    };
  }
  if (node.type === 'wait') {
    return {
      amount: int(body.amount, 3, 0, 365),
      unit: ['minutes', 'hours', 'days'].includes(body.unit) ? body.unit : 'days',
      business_days: bool(body.business_days),
    };
  }
  if (node.type === 'condition') {
    const kinds = ['opened', 'clicked', 'replied', 'field', 'tag', 'reply_category'];
    return {
      kind: kinds.includes(body.kind) ? body.kind : 'opened',
      ref_node_id: body.ref_node_id ? Number(body.ref_node_id) : null,
      url_contains: String(body.url_contains || '').trim().slice(0, 255),
      field: String(body.field || '').trim().toLowerCase().slice(0, 64),
      op: ['equals', 'contains', 'empty', 'not_empty'].includes(body.op) ? body.op : 'not_empty',
      value: String(body.value || '').slice(0, 255),
      tag: String(body.tag || '').trim().slice(0, 64),
      category: CATEGORIES.some((c) => c.key === body.category) ? body.category : '',
      window_amount: int(body.window_amount, 2, 0, 365),
      window_unit: ['minutes', 'hours', 'days'].includes(body.window_unit) ? body.window_unit : 'days',
      mode: body.mode === 'end' ? 'end' : 'immediate',
      count_bots: bool(body.count_bots),
    };
  }
  if (node.type === 'action') {
    const kinds = ['add_tag', 'remove_tag', 'move_campaign', 'notify', 'stop', 'set_status'];
    return {
      kind: kinds.includes(body.kind) ? body.kind : 'add_tag',
      value: String(body.value || '').trim().slice(0, 255),
      campaign_id: body.campaign_id ? Number(body.campaign_id) : null,
    };
  }
  return {};
}

router.post('/:id/nodes/:nodeId', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const node = await loadNode(campaign, idParam(req, 'nodeId'));
  const patch = parseNodeConfig(node, req.body);
  if (node.type === 'action' && patch.kind === 'move_campaign' && patch.campaign_id) {
    const target = await db('campaigns').where({ id: patch.campaign_id }).first();
    if (!target || !access.canEditCampaign(req.user, target)) throw new HttpError(422, 'Choose a campaign you can edit.');
  }
  await seq.saveNodeConfig(node, patch);
  if (req.body.name !== undefined) await db('sequence_nodes').where({ id: node.id }).update({ name: String(req.body.name).trim().slice(0, 120) || null });
  return respondNode(req, res, campaign, node.id, 'Step saved.', req.body.active_variant);
});

router.post('/:id/nodes/:nodeId/delete', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const node = await loadNode(campaign, idParam(req, 'nodeId'));
  const keep = req.body.keep === 'no' ? 'no' : 'yes';
  const r = await seq.deleteNode(campaign.id, node.id, { keep });
  await audit(req, 'campaign.node_delete', { entity: 'campaign', entityId: campaign.id, meta: { node: node.id, type: node.type, removed: r.removed, moved: r.moved, completed: r.completed } });
  const extra = r.moved || r.completed ? ` ${r.moved} lead(s) moved on, ${r.completed} completed.` : '';
  flash(req, 'success', `Step removed.${extra}`);
  backToSequence(res, campaign.id, r.successor);
});

router.post('/:id/nodes/:nodeId/variants', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const node = await loadNode(campaign, idParam(req, 'nodeId'));
  if (node.type !== 'email') throw new HttpError(422, 'Only email steps have variants.');
  const vid = await seq.addVariant(node);
  return respondNode(req, res, campaign, node.id, 'Variant added.', vid);
});

async function loadVariant(campaign, variantId) {
  const v = await db('step_variants as v').join('sequence_nodes as n', 'n.id', 'v.node_id')
    .where({ 'v.id': variantId, 'n.campaign_id': campaign.id }).first('v.*');
  if (!v) throw new HttpError(404, 'Variant not found.');
  return v;
}

router.post('/:id/variants/:variantId', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const v = await loadVariant(campaign, idParam(req, 'variantId'));
  const d = validate(z.object({
    subject: z.string().max(998).optional().default(''),
    body: z.string().max(200000).optional().default(''),
    weight: z.coerce.number().int().min(1).max(100).optional().default(1),
  }), req.body);
  await seq.saveVariant(v, { ...d, isActive: bool(req.body.is_active) });
  await db('campaigns').where({ id: campaign.id }).update({ updated_at: now() });
  return respondNode(req, res, campaign, v.node_id, `Variant ${v.label} saved.`, v.id);
});

router.post('/:id/variants/:variantId/delete', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const v = await loadVariant(campaign, idParam(req, 'variantId'));
  await seq.deleteVariant(v);
  return respondNode(req, res, campaign, v.node_id, `Variant ${v.label} deleted.`);
});

// ------------------------------------------------------------------ preview & test send
async function previewData(req, campaign) {
  const node = await loadNode(campaign, Number(req.query.node) || -1);
  if (node.type !== 'email') throw new HttpError(422, 'Only email steps can be previewed.');
  const variants = await db('step_variants').where({ node_id: node.id }).orderBy('label');
  const variant = variants.find((v) => Number(v.id) === Number(req.query.variant)) || variants[0];
  const enrolled = await db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id').where('cl.campaign_id', campaign.id)
    .orderBy('cl.id').limit(100).select('l.id', 'l.email', 'l.first_name', 'l.last_name', 'cl.mailbox_id');
  let lead = null;
  if (req.query.email) {
    const q = access.scopeLeads(db('leads'), req.user).where({ email: normalizeEmail(req.query.email) });
    lead = await q.first();
  }
  if (!lead && req.query.lead) lead = await access.scopeLeads(db('leads'), req.user).where({ 'leads.id': Number(req.query.lead) }).first();
  if (!lead && enrolled.length) lead = await db('leads').where({ id: enrolled[0].id }).first();
  if (!lead) {
    lead = { id: 0, email: 'jane@example.com', first_name: 'Jane', last_name: 'Doe', company: 'Example Co', title: 'Head of Operations', timezone: null, custom_json: '{}', content_json: '{}' };
  }
  const enr = enrolled.find((e) => Number(e.id) === Number(lead.id));
  let mailbox = enr?.mailbox_id ? await db('mailboxes').where({ id: enr.mailbox_id }).first() : null;
  if (!mailbox) {
    mailbox = await db('campaign_mailboxes as cm').join('mailboxes as m', 'm.id', 'cm.mailbox_id').where('cm.campaign_id', campaign.id).first('m.*');
  }
  mailbox = mailbox || { id: 0, email: 'you@yourdomain.com', display_name: 'Your Name', signature_text: '', signature_html: '' };
  const settings = campaignSettings(campaign);
  const cfg = nodeConfig(node);
  const prevStep = cfg.step_number > 1 ? (await seq.emailSteps(campaign.id)).find((s) => s.cfg.step_number === cfg.step_number - 1) : null;
  let previousSubject = '';
  if (prevStep && cfg.thread_mode === 'reply') {
    const pv = await db('step_variants').where({ node_id: prevStep.node.id, is_active: 1 }).orderBy('label').first();
    previousSubject = pv?.subject || '';
  }
  const ctx = await prepareRenderContext(mailbox);
  const out = renderMessage({ lead, mailbox, settings, nodeCfg: cfg, variant, nodeId: node.id, msgRef: 'preview', ctx, previousSubject, preview: true });
  return { node, cfg, variants, variant, enrolled, lead, mailbox, out };
}

router.get('/:id/preview', async (req, res) => {
  const campaign = await loadCampaign(req);
  const data = await previewData(req, campaign);
  const frameQs = new URLSearchParams({ node: data.node.id, variant: data.variant?.id || '', lead: data.lead.id || '' }).toString();
  res.partial('campaigns/_preview', { campaign, ...data, frameQs, canEdit: access.canEditCampaign(req.user, campaign) });
});

router.get('/:id/preview/frame', async (req, res) => {
  const campaign = await loadCampaign(req);
  const { out } = await previewData(req, campaign);
  res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src https: data:; style-src 'unsafe-inline'");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  const body = out.html || `<pre style="white-space:pre-wrap;font:14px/1.6 Arial,sans-serif;margin:0">${escapeHtml(out.text)}</pre>`;
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><base target="_blank"></head><body style="margin:16px;background:#fff;color:#222">${body}</body></html>`);
});

router.post('/:id/test-send', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const to = normalizeEmail(req.body.to || req.user.email);
  let result;
  try {
    const engine = require('../engine');
    if (typeof engine.sendTest !== 'function') throw new Error('Sending engine is not installed yet.');
    result = await engine.sendTest({
      campaignId: campaign.id, nodeId: Number(req.body.node), variantId: Number(req.body.variant) || null,
      leadId: Number(req.body.lead) || null, to, userId: req.user.id,
    });
  } catch (err) {
    result = { ok: false, error: err.message || 'Test send failed.' };
  }
  const msg = result.ok ? `Test email sent to ${to}.` : `Test send failed: ${result.error || 'unknown error'}`;
  if (isHtmx(req)) {
    return res.send(`<div class="alert ${result.ok ? 'alert-success' : 'alert-danger'} mb-0">${escapeHtml(msg)}</div>`);
  }
  flash(req, result.ok ? 'success' : 'error', msg);
  backToSequence(res, campaign.id, req.body.node);
});

// ------------------------------------------------------------------ leads tab
router.get('/:id/leads', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const status = ENROLLMENT_STATUS.includes(req.query.status) ? req.query.status : '';
  const q = String(req.query.q || '').trim();
  const query = db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id').leftJoin('mailboxes as m', 'm.id', 'cl.mailbox_id')
    .leftJoin('sequence_nodes as n', 'n.id', 'cl.current_node_id')
    .where('cl.campaign_id', campaign.id)
    .select('cl.*', 'l.email', 'l.first_name', 'l.last_name', 'l.company', 'l.title', 'l.validation_status', 'm.email as mailbox_email', 'n.type as node_type', 'n.config_json as node_config')
    .orderBy('cl.id', 'desc');
  if (status) query.where('cl.status', status);
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    query.where((w) => w.whereRaw('LOWER(l.email) LIKE ?', [like]).orWhereRaw('LOWER(l.company) LIKE ?', [like])
      .orWhereRaw('LOWER(l.first_name) LIKE ?', [like]).orWhereRaw('LOWER(l.last_name) LIKE ?', [like]));
  }
  const page = await paginate(query, { page: req.query.page, perPage: 50 });
  const statusCounts = Object.fromEntries((await db('campaign_leads').where({ campaign_id: campaign.id }).groupBy('status').select('status').count({ n: '*' }))
    .map((r) => [r.status, Number(r.n)]));
  const steps = await seq.emailSteps(campaign.id);
  const tags = await db('lead_tags').distinct('tag').orderBy('tag').limit(200).pluck('tag');
  const imports = await db('imports').orderBy('id', 'desc').limit(30).select('id', 'source_name', 'created_at');
  res.page('campaigns/leads', { ...hd, title: `${campaign.name} · Leads`, tabKey: 'leads', page, status, q, statusCounts, steps, tags, imports, finalStatuses: ENROLLMENT_FINAL });
});

router.post('/:id/leads/add', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const d = validate(z.object({ mode: z.enum(['tag', 'search', 'import', 'emails']), value: z.string().max(500000) }), req.body);
  const ids = await svc.findLeadIds(d, (qb) => access.scopeLeads(qb, req.user));
  if (!ids.length) {
    flash(req, 'warning', 'No matching active leads found.');
    return res.redirect(`/campaigns/${campaign.id}/leads`);
  }
  const r = await enrollLeads(campaign.id, ids, { userId: req.user.id, skipActiveElsewhere: req.body.skip_other_present ? bool(req.body.skip_other) : undefined });
  await audit(req, 'campaign.enroll', { entity: 'campaign', entityId: campaign.id, meta: r });
  const skipped = [
    r.existing && `${r.existing} already enrolled`, r.suppressed && `${r.suppressed} suppressed`,
    r.otherCampaign && `${r.otherCampaign} active in another campaign`, r.inactive && `${r.inactive} bounced/unsubscribed`,
  ].filter(Boolean);
  flash(req, r.added ? 'success' : 'warning', `Added ${r.added} lead(s).${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}${r.note ? ` ${r.note}` : ''}`);
  res.redirect(`/campaigns/${campaign.id}/leads`);
});

router.post('/:id/leads/action', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const action = String(req.body.action || '');
  const ids = arr(req.body.ids).map(Number).filter(Boolean);
  if (!ids.length) throw new HttpError(422, 'Select at least one lead.');
  const n = await svc.applyLeadAction(campaign, ids, action, { userId: req.user.id, step: int(req.body.step, 1, 1, 100) });
  if (['remove', 'stop', 'restart'].includes(action)) await audit(req, `campaign.leads_${action}`, { entity: 'campaign', entityId: campaign.id, meta: { count: n } });
  let note = '';
  if (n && ['restart', 'resume'].includes(action)) {
    const after = await db('campaigns').where({ id: campaign.id }).first('status');
    note = startNote({ status: after.status, reopened: campaign.status === 'completed' && after.status === 'active' });
  }
  flash(req, 'success', `${n} lead(s) updated.${note ? ` ${note}` : ''}`);
  res.redirect(`/campaigns/${campaign.id}/leads${req.body.return_qs ? `?${String(req.body.return_qs).replace(/^\?/, '')}` : ''}`);
});

// ------------------------------------------------------------------ schedule
router.get('/:id/schedule', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const tz = hd.settings.timezone;
  res.page('campaigns/schedule', {
    ...hd, title: `${campaign.name} · Schedule`, tabKey: 'schedule',
    startLocal: svc.toLocalInput(campaign.start_at, tz), endLocal: svc.toLocalInput(campaign.end_at, tz),
  });
});

router.post('/:id/schedule', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const b = req.body;
  const timezone = validZone(String(b.timezone || '').trim()) ? String(b.timezone).trim() : null;
  if (!timezone) throw new HttpError(422, 'Enter a valid IANA timezone, e.g. Europe/London.');
  const days = arr(b.days).map(Number).filter((d) => d >= 1 && d <= 7);
  const starts = arr(b.window_start);
  const ends = arr(b.window_end);
  const windows = starts.map((s, i) => ({ start: String(s), end: String(ends[i] || '') }))
    .filter((w) => /^\d{2}:\d{2}$/.test(w.start) && /^\d{2}:\d{2}$/.test(w.end));
  if (!windows.length) throw new HttpError(422, 'Add at least one sending window.');
  if (windows.some((w) => w.end <= w.start)) throw new HttpError(422, 'Each window must end after it starts.');
  const blackout = String(b.blackout_dates || '').split(/[\s,;]+/).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const patch = {
    timezone_mode: b.timezone_mode === 'fixed' ? 'fixed' : 'lead',
    timezone,
    schedule: { days, windows, blackout_dates: [...new Set(blackout)].sort(), start_jitter_min: int(b.start_jitter_min, 45, 0, 240) },
    daily_new_leads: int(b.daily_new_leads, 0, 0, 100000),
    ramp: { enabled: bool(b.ramp_enabled), start: int(b.ramp_start, 10, 1, 10000), step: int(b.ramp_step, 5, 0, 10000) },
  };
  const startAt = svc.parseLocalDateTime(b.start_at, timezone);
  const endAt = svc.parseLocalDateTime(b.end_at, timezone);
  if (startAt && endAt && endAt <= startAt) throw new HttpError(422, 'End date must be after the start date.');
  const extra = { start_at: startAt, end_at: endAt };
  if (campaign.status === 'scheduled' && (!startAt || startAt <= now())) extra.status = 'active';
  if (campaign.status === 'active' && startAt && startAt > now()) extra.status = 'scheduled';
  await svc.updateSettings(campaign, patch, extra);
  flash(req, 'success', 'Schedule saved.');
  res.redirect(`/campaigns/${campaign.id}/schedule`);
});

// ------------------------------------------------------------------ mailboxes
router.get('/:id/mailboxes', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const ids = await access.mailboxIdsForUser(req.user);
  const q = db('mailboxes').whereNot({ status: 'disabled' }).orderBy('email');
  if (ids !== null) q.whereIn('id', ids.length ? ids : [-1]);
  const mailboxes = await q;
  const selected = new Set((await db('campaign_mailboxes').where({ campaign_id: campaign.id }).pluck('mailbox_id')).map(Number));
  const hidden = ids === null ? 0 : [...selected].filter((id) => !ids.includes(id)).length;
  const dayStart = now() - 86400000;
  const sentRows = mailboxes.length ? await db('outbound_messages').whereIn('mailbox_id', mailboxes.map((m) => m.id)).where({ status: 'sent' })
    .where('sent_at', '>=', dayStart).groupBy('mailbox_id').select('mailbox_id').count({ n: '*' }) : [];
  const sent24 = Object.fromEntries(sentRows.map((r) => [r.mailbox_id, Number(r.n)]));
  res.page('campaigns/mailboxes', { ...hd, title: `${campaign.name} · Mailboxes`, tabKey: 'mailboxes', mailboxes, selected, hidden, sent24 });
});

router.post('/:id/mailboxes', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const manageable = await access.mailboxIdsForUser(req.user);
  await svc.setMailboxes(campaign.id, arr(req.body.mailbox_ids), manageable);
  await db('campaigns').where({ id: campaign.id }).update({ updated_at: now() });
  flash(req, 'success', 'Mailboxes saved.');
  res.redirect(`/campaigns/${campaign.id}/mailboxes`);
});

// ------------------------------------------------------------------ settings
router.get('/:id/settings', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  res.page('campaigns/settings', { ...hd, title: `${campaign.name} · Settings`, tabKey: 'settings' });
});

router.post('/:id/settings', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  const b = req.body;
  const pick = (v, allowed, def) => (allowed.includes(v) ? v : def);
  const emails = (v) => String(v || '').split(/[\s,;]+/).map(normalizeEmail).filter(Boolean).join(', ');
  const name = String(b.name || '').trim();
  if (!name) throw new HttpError(422, 'Campaign name is required.');
  const patch = {
    stop_on_reply: bool(b.stop_on_reply),
    stop_company_on_reply: bool(b.stop_company_on_reply),
    ooo_action: pick(b.ooo_action, ['pause', 'ignore', 'stop'], 'pause'),
    ooo_default_days: int(b.ooo_default_days, 7, 1, 90),
    missing_var_policy: pick(b.missing_var_policy, ['skip', 'empty'], 'skip'),
    validation_policy: pick(b.validation_policy, ['valid_only', 'valid_risky', 'not_invalid'], 'valid_risky'),
    validate_before_send: bool(b.validate_before_send),
    track_opens: bool(b.track_opens),
    track_clicks: bool(b.track_clicks),
    unsubscribe_required: bool(b.unsubscribe_required),
    unsubscribe_text: String(b.unsubscribe_text || 'Unsubscribe').trim().slice(0, 80) || 'Unsubscribe',
    list_unsubscribe_header: bool(b.list_unsubscribe_header),
    append_signature: bool(b.append_signature),
    sticky_unavailable: pick(b.sticky_unavailable, ['hold', 'reassign'], 'hold'),
    recipient_domain_daily_cap: int(b.recipient_domain_daily_cap, 10, 0, 10000),
    cc: emails(b.cc),
    bcc: emails(b.bcc),
    soft_bounce_limit: int(b.soft_bounce_limit, 3, 1, 20),
    skip_if_in_other_campaign: bool(b.skip_if_in_other_campaign),
    ab_auto_winner: {
      enabled: bool(b.ab_enabled),
      metric: pick(b.ab_metric, ['reply_rate', 'positive_rate', 'click_rate'], 'reply_rate'),
      min_sample: int(b.ab_min_sample, 100, 10, 100000),
      max_sample: int(b.ab_max_sample, 500, 10, 1000000),
      confidence: Math.min(0.99, Math.max(0.5, Number(b.ab_confidence) || 0.9)),
    },
    footer: String(b.footer || '').slice(0, 2000),
  };
  if (patch.ab_auto_winner.max_sample < patch.ab_auto_winner.min_sample) patch.ab_auto_winner.max_sample = patch.ab_auto_winner.min_sample;
  await svc.updateSettings(campaign, patch, { name: name.slice(0, 191), description: String(b.description || '').slice(0, 2000) });
  flash(req, 'success', 'Settings saved.');
  res.redirect(`/campaigns/${campaign.id}/settings`);
});

// ------------------------------------------------------------------ launch & lifecycle
router.get('/:id/launch', async (req, res) => {
  const campaign = await loadCampaign(req);
  const hd = await headerData(req, campaign);
  const check = await svc.launchChecklist(campaign.id);
  res.page('campaigns/launch', { ...hd, title: `${campaign.name} · Launch`, tabKey: 'launch', check });
});

router.post('/:id/launch', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  try {
    const status = await svc.launch(campaign, { acknowledge: bool(req.body.acknowledge) });
    await audit(req, 'campaign.launch', { entity: 'campaign', entityId: campaign.id, meta: { status } });
    flash(req, 'success', status === 'scheduled' ? 'Campaign scheduled. It will start at the configured start time.' : 'Campaign launched! Sending starts within the next sending window.');
    res.redirect(`/campaigns/${campaign.id}`);
  } catch (err) {
    if (err.status !== 422) throw err;
    flash(req, 'error', err.message);
    res.redirect(`/campaigns/${campaign.id}/launch`);
  }
});

const LIFECYCLE = {
  pause: { status: 'paused', message: 'Campaign paused. Queued emails will wait until you resume.' },
  resume: { status: 'active', message: 'Campaign resumed.' },
  archive: { status: 'archived', message: 'Campaign archived.' },
};

for (const [action, def] of Object.entries(LIFECYCLE)) {
  router.post(`/:id/${action}`, async (req, res) => {
    const campaign = await loadCampaign(req, { write: true });
    const status = await svc.setStatus(campaign, def.status);
    await audit(req, `campaign.${action}`, { entity: 'campaign', entityId: campaign.id, meta: { status } });
    flash(req, 'success', def.message);
    res.redirect(req.body.return_to === 'list' ? '/campaigns' : `/campaigns/${campaign.id}`);
  });
}

router.post('/:id/unarchive', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  if (campaign.status !== 'archived') throw new HttpError(422, 'Campaign is not archived.');
  const status = campaign.launched_at ? 'paused' : 'draft';
  await db('campaigns').where({ id: campaign.id }).update({ status, archived_at: null, updated_at: now() });
  await audit(req, 'campaign.unarchive', { entity: 'campaign', entityId: campaign.id });
  flash(req, 'success', `Campaign restored as ${status}.`);
  res.redirect(`/campaigns/${campaign.id}`);
});

router.post('/:id/duplicate', async (req, res) => {
  const campaign = await loadCampaign(req);
  if (!access.canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  const id = await svc.duplicate(campaign, req.user.id);
  await audit(req, 'campaign.duplicate', { entity: 'campaign', entityId: id, meta: { from: campaign.id } });
  flash(req, 'success', 'Campaign duplicated as a draft.');
  res.redirect(`/campaigns/${id}/sequence`);
});

router.post('/:id/delete', async (req, res) => {
  const campaign = await loadCampaign(req, { write: true });
  if (String(req.body.confirm_name || '').trim() !== campaign.name) throw new HttpError(422, 'Type the campaign name exactly to confirm deletion.');
  const mode = req.body.mode === 'all' ? 'all' : 'keep';
  await svc.deleteCampaign(campaign, mode);
  await audit(req, 'campaign.delete', { entity: 'campaign', entityId: campaign.id, meta: { name: campaign.name, mode } });
  flash(req, 'success', `Campaign “${campaign.name}” deleted.`);
  res.redirect('/campaigns');
});

module.exports = router;
