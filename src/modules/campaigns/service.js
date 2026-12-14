'use strict';
/**
 * Campaign lifecycle and settings (SRS §4.5, FR-SEQ-1/6/9/11, §4.8/§4.9).
 */
const { DateTime } = require('luxon');
const { db, now, j, js, insertId } = require('../../db');
const { DEFAULT_CAMPAIGN_SETTINGS, ENROLLMENT_LIVE, ENROLLMENT_PAUSED } = require('../../lib/constants');
const { requiredVariables } = require('../../lib/template');
const { validZone } = require('../../lib/schedule');
const { campaignSettings, deepMerge } = require('../../services/campaignSettings');
const { getSetting } = require('../../services/settings');
const { leadVars, leadContent, leadOverrides } = require('../../services/render');
const leadState = require('../../services/leadState');
const { HttpError } = require('../../web/middleware');
const seq = require('./sequence');
const { checkContent, hasOptOut } = require('./checks');

const SYSTEM_VARS = new Set(['sender_name', 'sender_first_name', 'sender_email', 'signature', 'unsubscribe_url', 'unsubscribe_link', 'day_of_week', 'greeting_time', 'company_name', 'company_address']);

/** Create a draft campaign with a root email step (variant A). Returns id. */
async function createCampaign({ name, description = '', userId }) {
  const general = await getSetting('general');
  const settings = structuredClone(DEFAULT_CAMPAIGN_SETTINGS);
  if (validZone(general.default_timezone)) settings.timezone = general.default_timezone;
  const t = now();
  const id = await db.transaction(async (trx) => {
    const cid = await insertId('campaigns', {
      owner_user_id: userId, name, description, status: 'draft', settings_json: js(settings), created_at: t, updated_at: t,
    }, trx);
    const nodeId = await insertId('sequence_nodes', {
      campaign_id: cid, type: 'email', config_json: js({ step_number: 1, thread_mode: 'new', body_format: 'text', track_opens: null, track_clicks: null }),
      position: 1, is_root: 1, created_at: t, updated_at: t,
    }, trx);
    await seq.createVariant(nodeId, { label: 'A' }, trx);
    return cid;
  });
  return id;
}

/** Merge a settings patch into campaigns.settings_json. Returns the full settings. */
async function updateSettings(campaign, patch, extra = {}) {
  const merged = deepMerge(campaignSettings(campaign), patch);
  await db('campaigns').where({ id: campaign.id }).update({ settings_json: js(merged), updated_at: now(), ...extra });
  await retimeQueued(campaign.id);
  return merged;
}

/**
 * Queued emails keep the send time computed when they were queued. After the
 * schedule (or status) changes, make them due now: the dispatcher re-checks
 * each one against the current sending window and re-schedules it if needed.
 * Retries (attempt > 0) keep their back-off time.
 * @returns {Promise<number>} messages re-timed
 */
async function retimeQueued(campaignId) {
  const t = now();
  return db('outbound_messages')
    .where({ campaign_id: campaignId, status: 'queued', kind: 'campaign', attempt: 0 })
    .andWhere('scheduled_at', '>', t)
    .update({ scheduled_at: t, updated_at: t });
}

/** Replace the campaign's mailboxes within the ids the user may manage (others are kept). */
async function setMailboxes(campaignId, selectedIds, manageableIds) {
  const sel = [...new Set(selectedIds.map(Number).filter(Boolean))];
  await db.transaction(async (trx) => {
    const q = trx('campaign_mailboxes').where({ campaign_id: campaignId });
    if (manageableIds !== null) q.whereIn('mailbox_id', manageableIds.length ? manageableIds : [-1]);
    await q.del();
    const allowed = manageableIds === null ? sel : sel.filter((id) => manageableIds.includes(id));
    if (allowed.length) {
      await trx('campaign_mailboxes').insert(allowed.map((mailbox_id) => ({ campaign_id: campaignId, mailbox_id })))
        .onConflict(['campaign_id', 'mailbox_id']).ignore();
    }
  });
}

// ------------------------------------------------------------------ launch checklist
function item(level, title, detail = '', link = null) {
  return { level, title, detail, link };
}

function dnsProblems(dns) {
  const out = [];
  if (!dns || typeof dns !== 'object') return out;
  for (const key of ['spf', 'dkim']) {
    const r = dns[key] || dns.checks?.[key];
    if (!r) continue;
    const status = String(r.status || (r.ok === false ? 'fail' : r.ok === true ? 'pass' : '')).toLowerCase();
    if (['fail', 'error', 'missing', 'invalid'].includes(status)) out.push(`${key.toUpperCase()} ${status}${r.message ? `: ${r.message}` : ''}`);
  }
  return out;
}

/** Variables a lead lacks for one template (honours fallbacks & system vars). */
function missingFor(tpl, vars, content) {
  return requiredVariables(tpl).filter((k) => {
    if (SYSTEM_VARS.has(k)) return false;
    const v = k in content ? content[k] : vars[k];
    return v === undefined || v === null || String(v).trim() === '';
  });
}

/**
 * Pre-launch checks (FR-SEQ-11).
 * @returns {Promise<{ items: Array<{level:'ok'|'warning'|'error',title,detail,link}>, errors:number, warnings:number }>}
 */
async function launchChecklist(campaignId) {
  const campaign = await db('campaigns').where({ id: campaignId }).first();
  if (!campaign) throw new HttpError(404, 'Campaign not found');
  const settings = campaignSettings(campaign);
  const base = `/campaigns/${campaignId}`;
  const items = [];

  // Mailboxes
  const mbs = await db('campaign_mailboxes as cm').join('mailboxes as m', 'm.id', 'cm.mailbox_id').where('cm.campaign_id', campaignId)
    .select('m.id', 'm.email', 'm.status', 'm.domain_id', 'm.warming_until');
  const active = mbs.filter((m) => m.status === 'active');
  if (!mbs.length) items.push(item('error', 'No sending mailbox selected', 'Pick at least one mailbox for this campaign.', `${base}/mailboxes`));
  else if (!active.length) items.push(item('error', 'No active mailbox', `Selected mailboxes are ${[...new Set(mbs.map((m) => m.status))].join(', ')}.`, `${base}/mailboxes`));
  else items.push(item('ok', `${active.length} active mailbox${active.length > 1 ? 'es' : ''}`));
  const inactive = mbs.filter((m) => m.status !== 'active');
  if (active.length && inactive.length) items.push(item('warning', `${inactive.length} selected mailbox(es) will not send`, inactive.map((m) => `${m.email} (${m.status})`).join(', '), `${base}/mailboxes`));

  // Sequence content
  const steps = await seq.emailSteps(campaignId);
  if (!steps.length) items.push(item('error', 'The sequence has no email step', '', `${base}/sequence`));
  const variants = steps.length ? await db('step_variants').whereIn('node_id', steps.map((s) => s.node.id)).where({ is_active: 1 }) : [];
  const contentErrors = [];
  const contentWarnings = [];
  for (const { node, cfg } of steps) {
    const vs = variants.filter((v) => Number(v.node_id) === Number(node.id));
    const isFirst = cfg.step_number === 1;
    if (!vs.length) contentErrors.push(`Step ${cfg.step_number}: no active variant`);
    for (const v of vs) {
      const tag = `Step ${cfg.step_number}${vs.length > 1 ? ` · variant ${v.label}` : ''}`;
      if (!String(v.body || '').trim()) contentErrors.push(`${tag}: body is empty`);
      if (!String(v.subject || '').trim() && (isFirst || cfg.thread_mode !== 'reply')) contentErrors.push(`${tag}: subject is empty`);
      const c = checkContent({ subject: v.subject || '', body: v.body || '', format: cfg.body_format });
      c.errors.forEach((e) => contentErrors.push(`${tag}: ${e}`));
    }
    if (isFirst && settings.unsubscribe_required && vs.some((v) => !hasOptOut(v.body))) {
      contentWarnings.push('First email has no unsubscribe link or opt-out wording ({{unsubscribe_link}} or "reply no…").');
    }
  }
  if (contentErrors.length) items.push(item('error', 'Email content needs attention', contentErrors.join('\n'), `${base}/sequence`));
  else if (steps.length) items.push(item('ok', `${steps.length} email step${steps.length > 1 ? 's' : ''} ready`));
  contentWarnings.forEach((w) => items.push(item('warning', 'Missing opt-out', w, `${base}/sequence`)));

  // Leads & variables
  const leadCount = Number((await db('campaign_leads').where({ campaign_id: campaignId }).whereIn('status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).count({ n: '*' }).first()).n);
  if (!leadCount) items.push(item('warning', 'No leads enrolled yet', 'You can launch now and add leads later.', `${base}/leads`));
  else {
    items.push(item('ok', `${leadCount.toLocaleString('en-US')} lead(s) enrolled`));
    const missing = await missingVariableReport(campaignId, steps, variants);
    if (missing.length) {
      const policy = settings.missing_var_policy === 'skip' ? 'These leads will be skipped and flagged.' : 'The variables will be sent empty.';
      items.push(item('warning', 'Some leads are missing variables', `${missing.map((m) => `{{${m.key}}}: ${m.count} lead(s)`).join('\n')}\n${policy}`, `${base}/leads`));
    }
  }

  // Schedule
  const sched = settings.schedule || {};
  const validWindows = (sched.windows || []).filter((w) => /^\d{1,2}:\d{2}$/.test(w.start) && /^\d{1,2}:\d{2}$/.test(w.end) && w.end > w.start);
  if (!(sched.days || []).length) items.push(item('error', 'No sending days selected', '', `${base}/schedule`));
  else if (!validWindows.length) items.push(item('error', 'No valid sending window', 'Each window needs a start before its end.', `${base}/schedule`));
  else items.push(item('ok', 'Sending schedule set'));
  if (campaign.end_at && Number(campaign.end_at) < now()) items.push(item('warning', 'End date is in the past', 'No new leads will start.', `${base}/schedule`));

  // DNS health & tracking domains
  const domainIds = [...new Set(mbs.map((m) => m.domain_id).filter(Boolean))];
  const domains = domainIds.length ? await db('domains').whereIn('id', domainIds) : [];
  for (const d of domains) {
    const dns = j(d.dns_json, null);
    if (!dns) { items.push(item('warning', `DNS not checked for ${d.name}`, 'Run a health check to verify SPF, DKIM and DMARC.', '/deliverability')); continue; }
    const probs = dnsProblems(dns);
    if (probs.length) items.push(item('error', `DNS authentication failing for ${d.name}`, probs.join('\n'), '/deliverability'));
    if ((settings.track_opens || settings.track_clicks) && !(d.tracking_host && d.tracking_verified_at)) {
      items.push(item('warning', `No verified tracking domain for ${d.name}`, 'Tracked links will use the app domain, which hurts deliverability.', '/deliverability'));
    }
  }
  if (domains.length && !items.some((i) => i.title.startsWith('DNS'))) items.push(item('ok', 'DNS authentication checked'));

  return { items, errors: items.filter((i) => i.level === 'error').length, warnings: items.filter((i) => i.level === 'warning').length };
}

/** Count enrolled leads missing each required variable (first 5000 leads). */
async function missingVariableReport(campaignId, steps, variants) {
  const leads = await db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id').where('cl.campaign_id', campaignId)
    .whereIn('cl.status', [...ENROLLMENT_LIVE, ...ENROLLMENT_PAUSED]).select('l.*').limit(5000);
  const counts = new Map();
  for (const lead of leads) {
    const vars = leadVars(lead);
    const content = leadContent(lead);
    const missing = new Set();
    for (const { node, cfg } of steps) {
      const ov = leadOverrides(lead, cfg.step_number);
      for (const v of variants.filter((x) => Number(x.node_id) === Number(node.id))) {
        missingFor(`${ov.subject ?? v.subject ?? ''}\n${ov.body ?? v.body ?? ''}`, vars, content).forEach((k) => missing.add(k));
      }
    }
    missing.forEach((k) => counts.set(k, (counts.get(k) || 0) + 1));
  }
  return [...counts.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

// ------------------------------------------------------------------ lifecycle
/** Launch (or schedule) a campaign. Throws 422 when the checklist has errors or unacknowledged warnings. */
async function launch(campaign, { acknowledge = false } = {}) {
  if (!['draft', 'paused', 'scheduled'].includes(campaign.status)) throw new HttpError(422, 'Only draft or paused campaigns can be launched.');
  const check = await launchChecklist(campaign.id);
  if (check.errors) throw new HttpError(422, 'Fix the blocking issues in the launch checklist first.');
  if (check.warnings && !acknowledge) throw new HttpError(422, 'Please review and acknowledge the warnings.');
  const t = now();
  const status = campaign.start_at && Number(campaign.start_at) > t ? 'scheduled' : 'active';
  await db('campaigns').where({ id: campaign.id }).update({ status, launched_at: campaign.launched_at || t, updated_at: t });
  if (status === 'active') await retimeQueued(campaign.id);
  return status;
}

async function setStatus(campaign, status) {
  const allowed = {
    paused: ['active', 'scheduled', 'archived'],
    active: ['paused'],
    archived: ['draft', 'paused', 'completed', 'active', 'scheduled'],
    draft: ['archived'],
  };
  if (!(allowed[status] || []).includes(campaign.status)) throw new HttpError(422, `Cannot change a ${campaign.status} campaign to ${status}.`);
  const patch = { status, updated_at: now() };
  if (status === 'archived') patch.archived_at = now();
  if (status === 'active' && campaign.start_at && Number(campaign.start_at) > now()) patch.status = 'scheduled';
  await db('campaigns').where({ id: campaign.id }).update(patch);
  if (patch.status === 'active') await retimeQueued(campaign.id);
  return patch.status;
}

/** Duplicate settings, mailboxes, sequence & variants (not leads). Returns new id. */
async function duplicate(campaign, userId) {
  const t = now();
  return db.transaction(async (trx) => {
    const id = await insertId('campaigns', {
      owner_user_id: userId, name: `${campaign.name} (copy)`.slice(0, 191), description: campaign.description,
      status: 'draft', settings_json: campaign.settings_json, start_at: null, end_at: campaign.end_at, created_at: t, updated_at: t,
    }, trx);
    const mbs = await trx('campaign_mailboxes').where({ campaign_id: campaign.id }).pluck('mailbox_id');
    if (mbs.length) await trx('campaign_mailboxes').insert(mbs.map((mailbox_id) => ({ campaign_id: id, mailbox_id })));
    await seq.copySequence(campaign.id, id, trx);
    return id;
  });
}

/**
 * Delete a campaign. mode 'keep' keeps sent-message history and rolled-up stats;
 * mode 'all' also deletes messages, events and stats.
 */
async function deleteCampaign(campaign, mode = 'keep') {
  await db.transaction(async (trx) => {
    await trx('outbound_messages').where({ campaign_id: campaign.id, status: 'queued' }).update({ status: 'cancelled', updated_at: now() });
    if (mode === 'all') {
      const ids = trx('outbound_messages').where({ campaign_id: campaign.id }).select('id');
      await trx('tracked_links').whereIn('outbound_message_id', ids).del();
      await trx('events').where({ campaign_id: campaign.id }).del();
      await trx('outbound_messages').where({ campaign_id: campaign.id }).del();
      await trx('daily_stats').where({ campaign_id: campaign.id }).del();
    }
    await trx('campaign_mailboxes').where({ campaign_id: campaign.id }).del();
    await trx('campaign_leads').where({ campaign_id: campaign.id }).del();
    const nodeIds = trx('sequence_nodes').where({ campaign_id: campaign.id }).select('id');
    await trx('step_variants').whereIn('node_id', nodeIds).del();
    await trx('sequence_nodes').where({ campaign_id: campaign.id }).del();
    await trx('campaigns').where({ id: campaign.id }).del();
  });
}

// ------------------------------------------------------------------ per-lead actions (FR-SEQ-9)
const LEAD_ACTIONS = ['pause', 'resume', 'stop', 'restart', 'meeting', 'interested', 'not_interested', 'remove'];

/**
 * Apply an action to enrollments of a campaign. Returns number affected.
 * @param {object} campaign
 * @param {number[]} enrollmentIds
 * @param {string} action one of LEAD_ACTIONS
 * @param {{userId:number, step?:number}} opts
 */
async function applyLeadAction(campaign, enrollmentIds, action, { userId, step = 1 } = {}) {
  if (!LEAD_ACTIONS.includes(action)) throw new HttpError(422, 'Unknown action.');
  const rows = await db('campaign_leads').where({ campaign_id: campaign.id }).whereIn('id', enrollmentIds.map(Number));
  let n = 0;
  let restartNode = null;
  if (action === 'restart') {
    const steps = await seq.emailSteps(campaign.id);
    restartNode = steps.find((s) => Number(s.cfg.step_number) === Number(step))?.node;
    if (!restartNode) throw new HttpError(422, `Step ${step} does not exist.`);
  }
  for (const cl of rows) {
    let ok = false;
    switch (action) {
      case 'pause': ok = await leadState.pauseEnrollment(cl.id, 'paused_manual', { userId, reason: 'manual' }); break;
      case 'resume': ok = await leadState.resumeEnrollment(cl.id, { userId }); break;
      case 'stop': ok = await leadState.stopEnrollment(cl.id, 'stopped', 'manual', { userId }); break;
      case 'meeting':
        await leadState.markMeetingBooked(cl.lead_id, { source: 'manual', userId, campaignId: campaign.id });
        ok = true;
        break;
      case 'interested':
      case 'not_interested':
        await db('campaign_leads').where({ id: cl.id }).update({ reply_category: action, updated_at: now() });
        if (action === 'not_interested') await leadState.stopEnrollment(cl.id, 'stopped', 'not_interested', { userId });
        ok = true;
        break;
      case 'restart':
        await leadState.cancelQueued(cl.id);
        await db('campaign_leads').where({ id: cl.id }).update({
          status: 'active', current_node_id: restartNode.id, node_entered_at: now(), next_run_at: now(), resume_at: null,
          stop_reason: null, stop_meta_json: null, completed_at: null, updated_at: now(),
        });
        await leadState.recordEvent({ type: 'status', campaignLeadId: cl.id, leadId: cl.lead_id, campaignId: campaign.id, userId, meta: { from: cl.status, to: 'active', reason: `restart_step_${step}` } });
        ok = true;
        break;
      case 'remove':
        await leadState.cancelQueued(cl.id);
        await db('campaign_leads').where({ id: cl.id }).del();
        ok = true;
        break;
      default: break;
    }
    if (ok) n++;
  }
  return n;
}

/** Resolve lead ids for the "Add leads" modal. mode: tag | search | import | emails */
async function findLeadIds({ mode, value }, scopeFn) {
  const q = db('leads').where('global_status', 'active');
  scopeFn(q);
  const v = String(value || '').trim();
  if (!v) throw new HttpError(422, 'Enter a value to select leads.');
  if (mode === 'tag') q.whereIn('id', db('lead_tags').where({ tag: v }).select('lead_id'));
  else if (mode === 'import') q.where({ source_import_id: Number(v) || -1 });
  else if (mode === 'emails') {
    const emails = [...new Set(v.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    q.whereIn('email', emails.length ? emails : ['-']);
  } else {
    const like = `%${v.toLowerCase()}%`;
    q.where((w) => w.whereRaw('LOWER(email) LIKE ?', [like]).orWhereRaw('LOWER(company) LIKE ?', [like])
      .orWhereRaw('LOWER(first_name) LIKE ?', [like]).orWhereRaw('LOWER(last_name) LIKE ?', [like]));
  }
  return (await q.limit(50000).pluck('id')).map(Number);
}

/** Parse "YYYY-MM-DDTHH:mm" in a zone to epoch ms (null when empty/invalid). */
function parseLocalDateTime(value, tz) {
  if (!value) return null;
  const dt = DateTime.fromISO(String(value), { zone: validZone(tz) ? tz : 'UTC' });
  return dt.isValid ? dt.toMillis() : null;
}

/** Format epoch ms for a datetime-local input in a zone. */
function toLocalInput(ms, tz) {
  if (!ms) return '';
  return DateTime.fromMillis(Number(ms), { zone: validZone(tz) ? tz : 'UTC' }).toFormat("yyyy-LL-dd'T'HH:mm");
}

module.exports = {
  createCampaign, updateSettings, retimeQueued, setMailboxes, launchChecklist, missingVariableReport, launch, setStatus, duplicate,
  deleteCampaign, applyLeadAction, findLeadIds, parseLocalDateTime, toLocalInput, LEAD_ACTIONS,
};
