'use strict';
/** /leads — lead list, bulk actions, detail, GDPR export/erase (SRS §4.3, CMP-2). */
const express = require('express');
const { z } = require('zod');
const { db, now, j, js, insertId } = require('../../db');
const { normalizeEmail, isValidEmail, domainOf } = require('../../lib/email');
const { resolveTimezone } = require('../../lib/geo');
const { validZone } = require('../../lib/schedule');
const { ENROLLMENT_LIVE, ENROLLMENT_PAUSED } = require('../../lib/constants');
const { isAdmin, canEditCampaign } = require('../../services/access');
const { enrollLeads } = require('../../services/enrollment');
const { addSuppression, isSuppressed } = require('../../services/suppression');
const leadState = require('../../services/leadState');
const { enqueue } = require('../../services/jobs');
const { audit } = require('../../services/audit');
const { getSetting } = require('../../services/settings');
const { paginate } = require('../../services/paginate');
const { HttpError, flash, back, validate, idParam } = require('../../web/middleware');
const svc = require('./service');
const { STANDARD_FIELDS, slugKey, RESERVED } = require('./mapping');

const router = express.Router();
const STYLES = ['/public/css/leads.css'];
const TAG_RE = /^[\w .:+-]{1,64}$/;

function summarizeEnroll(r) {
  const parts = [`${r.added} added`];
  if (r.existing) parts.push(`${r.existing} already in campaign`);
  if (r.suppressed) parts.push(`${r.suppressed} suppressed`);
  if (r.otherCampaign) parts.push(`${r.otherCampaign} active in another campaign`);
  if (r.inactive) parts.push(`${r.inactive} bounced/unsubscribed`);
  return parts.join(' · ');
}

async function loadLead(req) {
  const lead = await svc.findLead(req.user, idParam(req));
  if (!lead) throw new HttpError(404, 'Lead not found.');
  return lead;
}

async function campaignForEnroll(req, campaignId) {
  const c = await db('campaigns').where({ id: Number(campaignId) || 0 }).first();
  if (!c || !canEditCampaign(req.user, c)) throw new HttpError(404, 'Campaign not found.');
  if (c.status === 'archived') throw new HttpError(422, 'That campaign is archived. Restore it first.');
  return c;
}

// ------------------------------------------------------------------ list
router.get('/', async (req, res) => {
  const f = svc.readFilters(req.query);
  const p = await paginate(svc.listQuery(req.user, f), { page: req.query.page, perPage: Number(req.query.per) || 50 });
  const tags = await svc.tagsFor(p.rows.map((r) => Number(r.id)));
  const [allTags, campaigns, owners, filterCampaigns] = await Promise.all([
    svc.allTags(),
    svc.enrollableCampaigns(req.user),
    isAdmin(req.user) ? db('users').orderBy('name').select('id', 'name', 'email') : [],
    db('campaigns').whereNot({ status: 'archived' }).orderBy('name').select('id', 'name'),
  ]);
  res.page('leads/index', {
    title: 'Leads', styles: STYLES, p, f, tags, allTags, campaigns, owners, filterCampaigns,
    hasFilters: !!(f.q || f.tag || f.status || f.validation || f.campaign || f.owner),
  });
});

router.get('/export', async (req, res) => {
  const f = svc.readFilters(req.query);
  await audit(req, 'leads.export', { meta: { filters: f } });
  await svc.streamLeadsCsv(res, svc.leadsQuery(req.user, f), `leads-${new Date().toISOString().slice(0, 10)}.csv`);
});

// ------------------------------------------------------------------ bulk actions
router.post('/bulk', async (req, res) => {
  const action = String(req.body.action || '');
  const ids = await svc.bulkIds(req.user, req.body);
  if (!ids.length) { flash(req, 'warning', 'Select at least one lead.'); return back(req, res, '/leads'); }

  if (action === 'export') {
    await audit(req, 'leads.export', { meta: { count: ids.length } });
    return svc.streamLeadsCsv(res, db('leads').whereIn('leads.id', ids.slice(0, 50000)), 'leads-selected.csv');
  }
  if (action === 'enroll') {
    const c = await campaignForEnroll(req, req.body.campaign_id);
    const r = await enrollLeads(c.id, ids, { userId: req.user.id });
    await audit(req, 'leads.enroll', { entity: 'campaign', entityId: c.id, meta: r });
    flash(req, r.added ? 'success' : 'warning', `${c.name}: ${summarizeEnroll(r)}${r.note ? ` ${r.note}` : ''}`);
  } else if (action === 'tag_add' || action === 'tag_remove') {
    const tag = String(req.body.tag || '').trim();
    if (!TAG_RE.test(tag)) throw new HttpError(422, 'Enter a tag (letters, numbers, spaces, - _ . : +).');
    if (action === 'tag_add') {
      for (let i = 0; i < ids.length; i += 500) {
        await db('lead_tags').insert(ids.slice(i, i + 500).map((id) => ({ lead_id: id, tag }))).onConflict(['lead_id', 'tag']).ignore();
      }
      flash(req, 'success', `Tagged ${ids.length} lead(s) with "${tag}".`);
    } else {
      for (let i = 0; i < ids.length; i += 500) await db('lead_tags').whereIn('lead_id', ids.slice(i, i + 500)).andWhere({ tag }).del();
      flash(req, 'success', `Removed "${tag}" from ${ids.length} lead(s).`);
    }
  } else if (action === 'validate') {
    for (let i = 0; i < ids.length; i += 500) await enqueue('validation.run', { leadIds: ids.slice(i, i + 500) });
    flash(req, 'success', `Validation queued for ${ids.length} lead(s). Results appear within a few minutes.`);
  } else if (action === 'suppress') {
    const emails = await db('leads').whereIn('id', ids).pluck('email');
    for (const e of emails) await addSuppression(e, 'manual', { source: 'leads_bulk', userId: req.user.id });
    for (const id of ids) await leadState.stopLead(id, 'stopped', 'suppressed', { userId: req.user.id });
    await audit(req, 'leads.suppress', { meta: { count: ids.length } });
    flash(req, 'success', `${emails.length} lead(s) added to the suppression list.`);
  } else if (action === 'delete') {
    const n = await svc.purgeLeads(ids);
    await audit(req, 'leads.delete', { meta: { count: n } });
    flash(req, 'success', `Deleted ${n} lead(s).`);
  } else {
    throw new HttpError(422, 'Unknown action.');
  }
  return back(req, res, '/leads');
});

// ------------------------------------------------------------------ create
router.get('/new', async (req, res) => {
  const fields = await db('lead_fields').orderBy('key');
  res.page('leads/new', { title: 'Add lead', styles: STYLES, fields, campaigns: await svc.enrollableCampaigns(req.user), form: {} });
});

const leadSchema = z.object({
  email: z.string().trim(),
  first_name: z.string().trim().max(120).optional().default(''),
  last_name: z.string().trim().max(120).optional().default(''),
  company: z.string().trim().max(191).optional().default(''),
  title: z.string().trim().max(191).optional().default(''),
  website: z.string().trim().max(255).optional().default(''),
  phone: z.string().trim().max(64).optional().default(''),
  city: z.string().trim().max(120).optional().default(''),
  country: z.string().trim().max(120).optional().default(''),
  timezone: z.string().trim().max(64).optional().default(''),
  linkedin_url: z.string().trim().max(255).optional().default(''),
});

/** Collect custom/content field maps from a form body. */
function fieldMaps(body, existing = {}) {
  const custom = {};
  const content = {};
  const take = (src, dst) => {
    if (src && typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        const key = slugKey(k);
        if (String(v ?? '').trim() !== '') dst[key] = String(v).trim();
      }
    }
  };
  take(body.custom, custom);
  take(body.content, content);
  const newKey = slugKey(body.new_field_key || '');
  if (body.new_field_key && String(body.new_field_value || '').trim()) {
    if (RESERVED.has(newKey) || STANDARD_FIELDS.some((s) => s.key === newKey)) throw new HttpError(422, `"${newKey}" is a reserved field name.`);
    (body.new_field_kind === 'content' ? content : custom)[newKey] = String(body.new_field_value).trim();
  }
  // keep step overrides that are not editable in the form
  for (const [k, v] of Object.entries(existing)) if (k.startsWith('__step') && !(k in content)) content[k] = v;
  return { custom, content, newKey: body.new_field_key ? newKey : null, newKind: body.new_field_kind === 'content' ? 'content' : 'custom' };
}

async function registerField(key, kind) {
  if (!key) return;
  const t = now();
  await db('lead_fields').insert({ key, label: key.replace(/_/g, ' '), kind, created_at: t, updated_at: t }).onConflict('key').ignore();
}

async function fallbackTz() {
  const general = await getSetting('general');
  return validZone(general.default_timezone) ? general.default_timezone : 'UTC';
}

router.post('/', async (req, res) => {
  const d = validate(leadSchema, req.body);
  const email = normalizeEmail(d.email);
  if (!isValidEmail(email)) throw new HttpError(422, 'Enter a valid email address.');
  const existing = await db('leads').where({ email }).first();
  if (existing) {
    flash(req, 'info', 'That lead already exists.');
    return res.redirect(`/leads/${existing.id}`);
  }
  const maps = fieldMaps(req.body);
  const tz = resolveTimezone({ timezone: d.timezone, country: d.country, state: maps.custom.state || maps.custom.region }, await fallbackTz());
  const t = now();
  const sup = await isSuppressed(email);
  const id = await insertId('leads', {
    email, email_domain: domainOf(email), first_name: d.first_name || null, last_name: d.last_name || null,
    company: d.company || null, title: d.title || null, website: d.website || null, phone: d.phone || null,
    city: d.city || null, country: d.country || null, linkedin_url: d.linkedin_url || null,
    timezone: tz.timezone, timezone_source: tz.source, custom_json: js(maps.custom), content_json: js(maps.content),
    global_status: sup ? (sup.reason === 'hard_bounce' ? 'bounced' : sup.reason === 'unsubscribed' ? 'unsubscribed' : 'suppressed') : 'active',
    owner_user_id: req.user.id, created_at: t, updated_at: t,
  });
  await registerField(maps.newKey, maps.newKind);
  const tag = String(req.body.tag || '').trim();
  if (tag && TAG_RE.test(tag)) await db('lead_tags').insert({ lead_id: id, tag }).onConflict(['lead_id', 'tag']).ignore();
  if (req.body.campaign_id) {
    const c = await campaignForEnroll(req, req.body.campaign_id);
    const r = await enrollLeads(c.id, [id], { userId: req.user.id });
    flash(req, r.added ? 'success' : 'warning', r.added ? `Lead added and enrolled in ${c.name}.${r.note ? ` ${r.note}` : ''}` : `Lead added. Not enrolled: ${summarizeEnroll(r)}`);
  } else {
    flash(req, 'success', sup ? 'Lead added (address is on the suppression list).' : 'Lead added.');
  }
  await audit(req, 'lead.create', { entity: 'lead', entityId: id });
  res.redirect(`/leads/${id}`);
});

// ------------------------------------------------------------------ detail
router.get('/:id', async (req, res) => {
  const lead = await loadLead(req);
  const [tags, enrollments, items, fields, campaigns, owner, suppression] = await Promise.all([
    db('lead_tags').where({ lead_id: lead.id }).orderBy('tag').pluck('tag'),
    db('campaign_leads as cl').leftJoin('campaigns as c', 'c.id', 'cl.campaign_id').leftJoin('mailboxes as m', 'm.id', 'cl.mailbox_id')
      .where('cl.lead_id', lead.id).orderBy('cl.enrolled_at', 'desc')
      .select('cl.*', 'c.name as campaign_name', 'c.owner_user_id as campaign_owner', 'c.status as campaign_status', 'm.email as mailbox_email'),
    svc.timeline(lead.id),
    db('lead_fields').orderBy('key'),
    svc.enrollableCampaigns(req.user),
    lead.owner_user_id ? db('users').where({ id: lead.owner_user_id }).first('id', 'name', 'email') : null,
    isSuppressed(lead.email),
  ]);
  const fieldKinds = new Map(fields.map((f) => [f.key, f]));
  res.page('leads/show', {
    title: lead.email, styles: STYLES, lead, tags, enrollments, items, fields, fieldKinds, campaigns, owner, suppression,
    custom: j(lead.custom_json, {}), content: j(lead.content_json, {}), STANDARD_FIELDS,
    LIVE: [...ENROLLMENT_LIVE, 'error'], PAUSED: ENROLLMENT_PAUSED,
    canEditEnrollment: (e) => canEditCampaign(req.user, { owner_user_id: e.campaign_owner }),
  });
});

router.post('/:id', async (req, res) => {
  const lead = await loadLead(req);
  const d = validate(leadSchema, req.body);
  const email = normalizeEmail(d.email || lead.email);
  if (!isValidEmail(email)) throw new HttpError(422, 'Enter a valid email address.');
  if (email !== lead.email && await db('leads').where({ email }).whereNot({ id: lead.id }).first()) {
    throw new HttpError(422, 'Another lead already uses that email address.');
  }
  const maps = fieldMaps(req.body, j(lead.content_json, {}));
  const tz = resolveTimezone({ timezone: d.timezone, country: d.country, state: maps.custom.state || maps.custom.region }, await fallbackTz());
  await db('leads').where({ id: lead.id }).update({
    email, email_domain: domainOf(email), first_name: d.first_name || null, last_name: d.last_name || null,
    company: d.company || null, title: d.title || null, website: d.website || null, phone: d.phone || null,
    city: d.city || null, country: d.country || null, linkedin_url: d.linkedin_url || null,
    timezone: tz.timezone, timezone_source: tz.source, custom_json: js(maps.custom), content_json: js(maps.content),
    ...(email !== lead.email ? { validation_status: 'unknown', validation_reason: null, validated_at: null } : {}),
    updated_at: now(),
  });
  await registerField(maps.newKey, maps.newKind);
  await audit(req, 'lead.update', { entity: 'lead', entityId: lead.id });
  flash(req, 'success', 'Lead saved.');
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/tags', async (req, res) => {
  const lead = await loadLead(req);
  const tags = String(req.body.tag || '').split(',').map((t) => t.trim()).filter(Boolean);
  for (const tag of tags) {
    if (!TAG_RE.test(tag)) throw new HttpError(422, `Invalid tag "${tag}".`);
    await db('lead_tags').insert({ lead_id: lead.id, tag }).onConflict(['lead_id', 'tag']).ignore();
  }
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/tags/remove', async (req, res) => {
  const lead = await loadLead(req);
  await db('lead_tags').where({ lead_id: lead.id, tag: String(req.body.tag || '') }).del();
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/notes', async (req, res) => {
  const lead = await loadLead(req);
  const body = String(req.body.body || '').trim();
  if (!body) throw new HttpError(422, 'Write a note first.');
  const t = now();
  await db('notes').insert({ lead_id: lead.id, user_id: req.user.id, body: body.slice(0, 5000), created_at: t, updated_at: t });
  flash(req, 'success', 'Note added.');
  res.redirect(`/leads/${lead.id}#activity`);
});

router.post('/:id/enroll', async (req, res) => {
  const lead = await loadLead(req);
  const c = await campaignForEnroll(req, req.body.campaign_id);
  const r = await enrollLeads(c.id, [lead.id], { userId: req.user.id, skipActiveElsewhere: req.body.force === 'on' ? false : undefined });
  flash(req, r.added ? 'success' : 'warning', r.added ? `Enrolled in ${c.name}.${r.note ? ` ${r.note}` : ''}` : `Not enrolled: ${summarizeEnroll(r)}`);
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/enrollments/:eid/:action', async (req, res) => {
  const lead = await loadLead(req);
  const e = await db('campaign_leads as cl').join('campaigns as c', 'c.id', 'cl.campaign_id')
    .where('cl.id', idParam(req, 'eid')).andWhere('cl.lead_id', lead.id).first('cl.*', 'c.owner_user_id');
  if (!e) throw new HttpError(404, 'Enrollment not found.');
  if (!canEditCampaign(req.user, e)) throw new HttpError(403, 'You cannot change this campaign.');
  const opts = { userId: req.user.id };
  let ok = false;
  switch (req.params.action) {
    case 'pause': ok = await leadState.pauseEnrollment(e.id, 'paused_manual', { ...opts, reason: 'manual' }); break;
    case 'resume': ok = await leadState.resumeEnrollment(e.id, opts); break;
    case 'stop': ok = await leadState.stopEnrollment(e.id, 'stopped', 'manual', opts); break;
    case 'meeting': ok = (await leadState.markMeetingBooked(lead.id, { source: 'manual', userId: req.user.id, campaignId: e.campaign_id })) > 0; break;
    default: throw new HttpError(404, 'Unknown action.');
  }
  flash(req, ok ? 'success' : 'warning', ok ? 'Updated.' : 'Nothing to change for this enrollment.');
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/validate', async (req, res) => {
  const lead = await loadLead(req);
  await enqueue('validation.run', { leadIds: [lead.id], force: true });
  flash(req, 'success', 'Validation queued. Refresh in a minute to see the result.');
  res.redirect(`/leads/${lead.id}`);
});

router.post('/:id/unsubscribe', async (req, res) => {
  const lead = await loadLead(req);
  await leadState.unsubscribeLead(lead.id, { source: 'manual', userId: req.user.id });
  flash(req, 'success', 'Lead unsubscribed and suppressed.');
  res.redirect(`/leads/${lead.id}`);
});

router.get('/:id/export.json', async (req, res) => {
  const lead = await loadLead(req);
  const data = await svc.exportLeadData(lead.id);
  await audit(req, 'lead.gdpr_export', { entity: 'lead', entityId: lead.id });
  res.setHeader('Content-Disposition', `attachment; filename="lead-${lead.id}.json"`);
  res.type('application/json').send(JSON.stringify(data, null, 2));
});

router.post('/:id/erase', async (req, res) => {
  const lead = await loadLead(req);
  if (!isAdmin(req.user) && Number(lead.owner_user_id) !== Number(req.user.id)) throw new HttpError(403, 'Only admins or the lead owner can erase a lead.');
  if (normalizeEmail(req.body.confirm_email) !== lead.email) throw new HttpError(422, 'Type the lead email address to confirm erasure.');
  await svc.eraseLead(lead.id, req.user.id);
  await audit(req, 'lead.gdpr_erase', { entity: 'lead', entityId: lead.id });
  flash(req, 'success', 'Lead erased. The address stays on the suppression list so it is never contacted again.');
  res.redirect('/leads');
});

router.post('/:id/delete', async (req, res) => {
  const lead = await loadLead(req);
  await svc.purgeLeads([lead.id]);
  await audit(req, 'lead.delete', { entity: 'lead', entityId: lead.id });
  flash(req, 'success', 'Lead deleted.');
  res.redirect('/leads');
});

module.exports = router;
