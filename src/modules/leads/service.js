'use strict';
/** Lead queries, timeline, export, deletion & GDPR erase. */
const { db, now, j } = require('../../db');
const { scopeLeads, isAdmin } = require('../../services/access');
const { addSuppression } = require('../../services/suppression');
const { STANDARD_FIELDS } = require('./mapping');

const SORTS = {
  email: 'leads.email', name: 'leads.first_name', company: 'leads.company', created: 'leads.created_at',
  validation: 'leads.validation_status', status: 'leads.global_status',
};

/** Normalize list filters from a query object. */
function readFilters(q = {}) {
  return {
    q: String(q.q || '').trim().slice(0, 120),
    tag: String(q.tag || '').trim().slice(0, 64),
    status: String(q.status || '').trim(),
    validation: String(q.validation || '').trim(),
    campaign: Number(q.campaign) || null,
    owner: Number(q.owner) || null,
    sort: SORTS[q.sort] ? q.sort : 'created',
    dir: q.dir === 'asc' ? 'asc' : 'desc',
  };
}

/** Base leads query with access scope + filters (no select/order). */
function leadsQuery(user, f) {
  const qb = db('leads');
  scopeLeads(qb, user, 'leads');
  if (f.q) {
    // Wildcards in the term are harmless here (they only broaden the search).
    const like = `%${f.q}%`;
    qb.where((w) => {
      w.where('leads.email', 'like', like).orWhere('leads.first_name', 'like', like)
        .orWhere('leads.last_name', 'like', like).orWhere('leads.company', 'like', like);
    });
  }
  if (f.tag) qb.whereExists(db('lead_tags as lt').whereRaw('lt.lead_id = leads.id').andWhere('lt.tag', f.tag).select(db.raw('1')));
  if (f.status) qb.where('leads.global_status', f.status);
  if (f.validation) qb.where('leads.validation_status', f.validation);
  if (f.campaign) qb.whereExists(db('campaign_leads as clf').whereRaw('clf.lead_id = leads.id').andWhere('clf.campaign_id', f.campaign).select(db.raw('1')));
  if (f.owner && isAdmin(user)) qb.where('leads.owner_user_id', f.owner);
  return qb;
}

/** Ordered list query with campaign counts. */
function listQuery(user, f) {
  return leadsQuery(user, f)
    .select('leads.*', db.raw('(select count(*) from campaign_leads clc where clc.lead_id = leads.id) as campaign_count'))
    .orderBy(SORTS[f.sort], f.dir)
    .orderBy('leads.id', f.dir);
}

/** Tags for a set of lead ids -> Map(leadId -> [tags]). */
async function tagsFor(ids) {
  const map = new Map();
  if (!ids.length) return map;
  const rows = await db('lead_tags').whereIn('lead_id', ids).orderBy('tag');
  for (const r of rows) {
    const k = Number(r.lead_id);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r.tag);
  }
  return map;
}

/** All distinct tags (for filter dropdowns). */
async function allTags() {
  return db('lead_tags').distinct('tag').orderBy('tag').limit(500).pluck('tag');
}

/** Load a lead the user may access, or null. */
async function findLead(user, id) {
  return scopeLeads(db('leads').where('leads.id', id), user, 'leads').select('leads.*').first();
}

/** Resolve the ids targeted by a bulk action (explicit ids or the whole filtered set). */
async function bulkIds(user, body) {
  if (body.scope === 'filtered') {
    const f = readFilters(body);
    return (await leadsQuery(user, f).limit(50000).pluck('leads.id')).map(Number);
  }
  const raw = Array.isArray(body.ids) ? body.ids : body.ids ? [body.ids] : [];
  const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return [];
  // re-check access
  return (await scopeLeads(db('leads').whereIn('leads.id', ids), user, 'leads').pluck('leads.id')).map(Number);
}

const TIMELINE_STYLE = {
  open: ['eye', 'purple', 'Opened'], click: ['mouse-pointer-click', 'teal', 'Clicked a link'],
  bounce: ['circle-x', 'red', 'Bounced'], soft_bounce: ['circle-alert', 'amber', 'Soft bounce'],
  unsubscribe: ['ban', 'red', 'Unsubscribed'], ooo: ['plane', 'amber', 'Out of office'],
  auto_reply: ['bot', 'gray', 'Auto-reply'], meeting: ['calendar-check', 'teal', 'Meeting booked'],
  status: ['arrow-right-left', 'gray', 'Status changed'], note: ['sticky-note', 'blue', 'Note'],
};

/** Unified activity timeline for a lead (newest first). */
async function timeline(leadId, limit = 150) {
  const [events, outbound, inbound, notes, campaigns] = await Promise.all([
    db('events').where({ lead_id: leadId }).whereNotIn('type', ['sent', 'reply']).orderBy('occurred_at', 'desc').limit(limit),
    db('outbound_messages').where({ lead_id: leadId }).whereIn('status', ['sent', 'failed', 'uncertain']).whereNot({ kind: 'warmup' })
      .orderBy('sent_at', 'desc').limit(limit).select('id', 'kind', 'status', 'subject', 'sent_at', 'updated_at', 'campaign_id', 'thread_id', 'error'),
    db('inbound_messages').where({ lead_id: leadId }).orderBy('received_at', 'desc').limit(limit)
      .select('id', 'kind', 'category', 'subject', 'reply_text', 'text_body', 'received_at', 'thread_id', 'dsn_status'),
    db('notes').leftJoin('users', 'users.id', 'notes.user_id').where('notes.lead_id', leadId).orderBy('notes.created_at', 'desc').limit(limit)
      .select('notes.*', 'users.name as user_name'),
    db('campaigns').select('id', 'name'),
  ]);
  const cname = new Map(campaigns.map((c) => [Number(c.id), c.name]));
  const items = [];
  for (const e of events) {
    const [icon, color, title] = TIMELINE_STYLE[e.type] || ['activity', 'gray', e.type];
    const meta = j(e.meta_json, {}) || {};
    let detail = '';
    if (e.type === 'status' && meta.to) detail = `${meta.from || '—'} → ${meta.to}${meta.reason ? ` (${meta.reason})` : ''}`;
    else if (e.type === 'click' && meta.url) detail = meta.url;
    else if (meta.source) detail = `via ${meta.source}`;
    items.push({ at: Number(e.occurred_at), icon, color, title, detail, campaign: cname.get(Number(e.campaign_id)), classification: e.classification });
  }
  for (const m of outbound) {
    const failed = m.status !== 'sent';
    items.push({
      at: Number(m.sent_at || m.updated_at), icon: failed ? 'circle-alert' : 'send', color: failed ? 'red' : 'blue',
      title: failed ? `Send ${m.status}` : m.kind === 'manual' ? 'Reply sent' : 'Email sent',
      detail: m.subject || '', sub: failed ? m.error : null, campaign: cname.get(Number(m.campaign_id)),
      link: m.thread_id ? `/inbox/${m.thread_id}` : null,
    });
  }
  for (const m of inbound) {
    const isBounce = m.kind === 'bounce';
    items.push({
      at: Number(m.received_at), icon: isBounce ? 'circle-x' : m.kind === 'reply' ? 'reply' : 'bot',
      color: isBounce ? 'red' : m.kind === 'reply' ? 'green' : 'amber',
      title: isBounce ? `Bounce${m.dsn_status ? ` ${m.dsn_status}` : ''}` : m.kind === 'reply' ? 'Replied' : `Received ${m.kind.replace(/_/g, ' ')}`,
      detail: m.subject || '', sub: String(m.reply_text || m.text_body || '').slice(0, 220), category: m.category,
      link: m.thread_id ? `/inbox/${m.thread_id}` : null,
    });
  }
  for (const n of notes) {
    items.push({ at: Number(n.created_at), icon: 'sticky-note', color: 'blue', title: `Note by ${n.user_name || 'someone'}`, sub: n.body });
  }
  return items.filter((i) => i.at).sort((a, b) => b.at - a.at).slice(0, limit);
}

/** Everything stored about a lead (GDPR export, CMP-2). */
async function exportLeadData(leadId) {
  const lead = await db('leads').where({ id: leadId }).first();
  if (!lead) return null;
  const [tags, enrollments, outbound, inbound, events, notes, threads] = await Promise.all([
    db('lead_tags').where({ lead_id: leadId }).pluck('tag'),
    db('campaign_leads').leftJoin('campaigns', 'campaigns.id', 'campaign_leads.campaign_id').where('campaign_leads.lead_id', leadId)
      .select('campaign_leads.*', 'campaigns.name as campaign_name'),
    db('outbound_messages').where({ lead_id: leadId }).select('id', 'kind', 'status', 'to_email', 'subject', 'body_text', 'sent_at', 'opened_at', 'clicked_at', 'replied_at'),
    db('inbound_messages').where({ lead_id: leadId }).select('id', 'from_email', 'subject', 'text_body', 'kind', 'category', 'received_at'),
    db('events').where({ lead_id: leadId }).select('type', 'occurred_at', 'classification', 'meta_json'),
    db('notes').where({ lead_id: leadId }).select('body', 'created_at'),
    db('threads').where({ lead_id: leadId }).select('id', 'subject', 'category', 'status', 'last_message_at'),
  ]);
  return {
    exported_at: new Date().toISOString(),
    lead: { ...lead, custom_json: undefined, content_json: undefined, custom_fields: j(lead.custom_json, {}), content_fields: j(lead.content_json, {}) },
    tags, enrollments, outbound_messages: outbound, inbound_messages: inbound,
    events: events.map((e) => ({ ...e, meta: j(e.meta_json, null), meta_json: undefined })), notes, threads,
  };
}

/** Delete leads and every row that references them. */
async function purgeLeads(ids) {
  const list = [...new Set(ids.map(Number).filter(Boolean))];
  let n = 0;
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    await db.transaction(async (trx) => {
      const msgIds = await trx('outbound_messages').whereIn('lead_id', chunk).pluck('id');
      for (let k = 0; k < msgIds.length; k += 500) await trx('tracked_links').whereIn('outbound_message_id', msgIds.slice(k, k + 500)).del();
      const threadIds = await trx('threads').whereIn('lead_id', chunk).pluck('id');
      if (threadIds.length) {
        await trx('notes').whereIn('thread_id', threadIds).del();
        await trx('outbound_messages').whereIn('thread_id', threadIds).del();
      }
      await trx('outbound_messages').whereIn('lead_id', chunk).del();
      await trx('inbound_messages').whereIn('lead_id', chunk).del();
      await trx('events').whereIn('lead_id', chunk).del();
      await trx('notes').whereIn('lead_id', chunk).del();
      await trx('threads').whereIn('lead_id', chunk).del();
      await trx('campaign_leads').whereIn('lead_id', chunk).del();
      await trx('lead_tags').whereIn('lead_id', chunk).del();
      n += await trx('leads').whereIn('id', chunk).del();
    });
  }
  return n;
}

/** GDPR erase: delete everything, keep the address suppressed so it is never contacted again. */
async function eraseLead(leadId, userId) {
  const lead = await db('leads').where({ id: leadId }).first();
  if (!lead) return false;
  await purgeLeads([leadId]);
  await db('suppressions').where({ value: lead.email }).del();
  await addSuppression(lead.email, 'erased', { source: 'gdpr_erase', userId });
  return true;
}

/** Column list for CSV exports: standard fields + known custom/content keys. */
async function exportColumns() {
  const fields = await db('lead_fields').orderBy('kind').orderBy('key');
  return {
    standard: STANDARD_FIELDS.map((f) => f.key),
    custom: fields.filter((f) => f.kind === 'custom').map((f) => f.key),
    content: fields.filter((f) => f.kind === 'content').map((f) => f.key),
  };
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Stream leads as CSV (UTF-8 with BOM) to an HTTP response.
 * @param {import('express').Response} res
 * @param {import('knex').Knex.QueryBuilder} baseQuery leads query (filtered, unordered)
 */
async function streamLeadsCsv(res, baseQuery, filename = 'leads.csv') {
  const cols = await exportColumns();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const header = [...cols.standard, ...cols.custom, ...cols.content, 'tags', 'global_status', 'validation_status', 'created_at'];
  res.write('﻿' + header.map(csvCell).join(',') + '\n');
  let lastId = 0;
  for (;;) {
    const rows = await baseQuery.clone().select('leads.*').where('leads.id', '>', lastId).orderBy('leads.id', 'asc').limit(1000);
    if (!rows.length) break;
    const tags = await tagsFor(rows.map((r) => Number(r.id)));
    const lines = rows.map((r) => {
      const custom = j(r.custom_json, {});
      const content = j(r.content_json, {});
      return [
        ...cols.standard.map((k) => r[k]), ...cols.custom.map((k) => custom[k]), ...cols.content.map((k) => content[k]),
        (tags.get(Number(r.id)) || []).join('; '), r.global_status, r.validation_status,
        new Date(Number(r.created_at)).toISOString(),
      ].map(csvCell).join(',');
    });
    res.write(lines.join('\n') + '\n');
    lastId = Number(rows[rows.length - 1].id);
    if (rows.length < 1000) break;
  }
  res.end();
}

/** Campaigns a user can add leads to. */
async function enrollableCampaigns(user) {
  const q = db('campaigns').whereNotIn('status', ['archived', 'completed']).orderBy('created_at', 'desc').select('id', 'name', 'status');
  if (!isAdmin(user)) q.where('owner_user_id', user.id);
  return q;
}

module.exports = {
  SORTS, readFilters, leadsQuery, listQuery, tagsFor, allTags, findLead, bulkIds, timeline, exportLeadData,
  purgeLeads, eraseLead, streamLeadsCsv, enrollableCampaigns, exportColumns, csvCell, now,
};
