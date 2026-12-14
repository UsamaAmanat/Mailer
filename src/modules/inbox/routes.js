'use strict';
/**
 * Unified Inbox routes (mounted at /inbox).
 *
 *   GET  /                          three-pane inbox (filters, list, ?thread=ID)
 *   GET  /list                      thread list partial (htmx polling)
 *   GET  /threads/:id               thread view (partial for htmx, full page otherwise)
 *   GET  /messages/:id/body         sanitized inbound HTML for a sandboxed iframe (?images=1)
 *   GET  /threads/:id/snippets/:sid rendered snippet text
 *   POST /threads/:id/{read,unread,archive,unarchive,category,assign,note,tag,untag,reply,forward,add-contact}
 *   POST /threads/:id/lead/:action  pause | resume | stop | meeting
 *   POST /bulk                      { ids[], action: read|unread|archive }
 */
const express = require('express');
const { z } = require('zod');
const { db } = require('../../db');
const { sanitizeInbound } = require('../../lib/html');
const { flash, validate, idParam, HttpError } = require('../../web/middleware');
const svc = require('./service');

const router = express.Router();

const FILTER_KEYS = ['status', 'category', 'mailbox', 'campaign', 'assigned', 'q', 'from', 'to', 'page'];
const PAGE_ASSETS = { styles: ['/public/css/inbox.css'], scripts: ['/public/js/inbox.js'], wide: true };

function filtersFrom(query) {
  const f = {};
  for (const k of FILTER_KEYS) if (query[k] !== undefined && query[k] !== '') f[k] = String(query[k]);
  return f;
}

function isHtmx(req) {
  return req.get('HX-Request') === 'true';
}

async function listLocals(req) {
  const filters = filtersFrom(req.query);
  const list = await svc.listThreads(req.user, filters);
  return { filters, list, selectedId: Number(req.query.thread) || null };
}

/** Respond after a thread action: re-render the thread pane for htmx, redirect otherwise. */
async function afterAction(req, res, id, message, { refreshList = true } = {}) {
  if (isHtmx(req)) {
    const detail = await svc.threadDetail(req.user, id);
    const triggers = { toast: { message, type: 'success' } };
    if (refreshList) triggers['inbox:refresh'] = true;
    res.set('HX-Trigger', JSON.stringify(triggers));
    return res.partial('inbox/_thread', { ...detail, filters: filtersFrom(req.query) });
  }
  flash(req, 'success', message);
  const qs = new URLSearchParams({ ...filtersFrom(req.query), thread: String(id) }).toString();
  return res.redirect(`/inbox?${qs}`);
}

// ------------------------------------------------------------------ pages
router.get('/', async (req, res) => {
  const [locals, counts, options, categories] = await Promise.all([
    listLocals(req), svc.sidebarCounts(req.user), svc.filterOptions(req.user), svc.allCategories(),
  ]);
  let detail = null;
  if (locals.selectedId) {
    try {
      detail = await svc.threadDetail(req.user, locals.selectedId);
      if (detail.thread.status === 'unread') await svc.markRead(req.user, locals.selectedId);
    } catch (err) {
      if (err.status !== 404) throw err;
      locals.selectedId = null;
    }
  }
  res.page('inbox/index', { title: 'Inbox', ...PAGE_ASSETS, ...locals, counts, options, categories, detail });
});

router.get('/list', async (req, res) => {
  const [locals, categories] = await Promise.all([listLocals(req), svc.allCategories()]);
  res.partial('inbox/_list', { ...locals, categories });
});

router.get('/threads/:id', async (req, res) => {
  const id = idParam(req);
  const detail = await svc.threadDetail(req.user, id);
  if (detail.thread.status === 'unread') {
    await svc.markRead(req.user, id);
    detail.thread.status = 'read';
  }
  if (isHtmx(req)) {
    res.set('HX-Trigger', JSON.stringify({ 'inbox:read': { id } }));
    return res.partial('inbox/_thread', { ...detail, filters: filtersFrom(req.query) });
  }
  const qs = new URLSearchParams({ ...filtersFrom(req.query), thread: String(id) }).toString();
  res.redirect(`/inbox?${qs}`);
});

router.get('/messages/:id/body', async (req, res) => {
  const m = await svc.loadInbound(req.user, idParam(req));
  const allowImages = req.query.images === '1';
  const html = m.html_body
    ? sanitizeInbound(m.html_body, { allowImages })
    : `<pre style="white-space:pre-wrap;font:14px/1.55 system-ui,sans-serif;margin:0">${require('../../lib/html').escapeHtml(m.text_body || '')}</pre>`;
  res.set('Content-Security-Policy', "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Cache-Control', 'private, no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:0;padding:14px 16px;font:14px/1.55 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937;background:#fff;word-wrap:break-word}img{max-width:100%;height:auto}blockquote{margin:0 0 0 8px;padding-left:10px;border-left:3px solid #e5e7eb;color:#6b7280}a{color:#4f46e5}table{max-width:100%}</style></head><body>${html}</body></html>`);
});

router.get('/outbound/:id/body', async (req, res) => {
  const o = await db('outbound_messages').where({ id: idParam(req) }).first();
  if (!o) throw new HttpError(404, 'Message not found.');
  if (o.thread_id) await svc.loadThread(req.user, o.thread_id);
  else {
    const ids = await require('../../services/access').mailboxIdsForUser(req.user);
    if (ids !== null && !ids.includes(Number(o.mailbox_id))) throw new HttpError(404, 'Message not found.');
  }
  const html = o.body_html ? sanitizeInbound(o.body_html, { allowImages: false }) : `<pre style="white-space:pre-wrap;font:14px/1.55 system-ui,sans-serif;margin:0">${require('../../lib/html').escapeHtml(o.body_text || '')}</pre>`;
  res.set('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  res.set('Cache-Control', 'private, no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;padding:14px 16px;font:14px/1.55 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937;background:#fff}</style></head><body>${html}</body></html>`);
});

router.get('/threads/:id/snippets/:sid', async (req, res) => {
  const text = await svc.renderSnippet(req.user, idParam(req), idParam(req, 'sid'));
  res.type('text').send(text);
});

// ------------------------------------------------------------------ actions
router.post('/threads/:id/read', async (req, res) => {
  const id = idParam(req);
  await svc.setStatus(req.user, id, 'read');
  return afterAction(req, res, id, 'Marked as read');
});

router.post('/threads/:id/unread', async (req, res) => {
  const id = idParam(req);
  await svc.setStatus(req.user, id, 'unread');
  if (isHtmx(req)) {
    res.set('HX-Trigger', JSON.stringify({ toast: { message: 'Marked as unread', type: 'success' }, 'inbox:refresh': true }));
    return res.partial('inbox/_empty_thread', {});
  }
  flash(req, 'success', 'Marked as unread');
  return res.redirect(`/inbox?${new URLSearchParams(filtersFrom(req.query)).toString()}`);
});

router.post('/threads/:id/archive', async (req, res) => {
  const id = idParam(req);
  await svc.setStatus(req.user, id, 'archived');
  if (isHtmx(req)) {
    res.set('HX-Trigger', JSON.stringify({ toast: { message: 'Conversation archived', type: 'success' }, 'inbox:refresh': true, 'inbox:archived': { id } }));
    return res.partial('inbox/_empty_thread', {});
  }
  flash(req, 'success', 'Conversation archived');
  return res.redirect(`/inbox?${new URLSearchParams(filtersFrom(req.query)).toString()}`);
});

router.post('/threads/:id/unarchive', async (req, res) => {
  const id = idParam(req);
  await svc.setStatus(req.user, id, 'read');
  return afterAction(req, res, id, 'Moved back to inbox');
});

router.post('/threads/:id/category', async (req, res) => {
  const id = idParam(req);
  const { category } = validate(z.object({ category: z.string().trim().min(1).max(32) }), req.body);
  await svc.setCategory(req.user, id, category);
  return afterAction(req, res, id, 'Category updated');
});

router.post('/threads/:id/assign', async (req, res) => {
  const id = idParam(req);
  await svc.assign(req.user, id, req.body.user_id);
  return afterAction(req, res, id, req.body.user_id ? 'Conversation assigned' : 'Unassigned');
});

router.post('/threads/:id/lead/:action', async (req, res) => {
  const id = idParam(req);
  const action = String(req.params.action);
  await svc.leadAction(req.user, id, action);
  const msg = { pause: 'Lead paused', resume: 'Lead resumed', stop: 'Lead stopped', meeting: 'Marked as meeting booked' }[action] || 'Done';
  return afterAction(req, res, id, msg);
});

router.post('/threads/:id/note', async (req, res) => {
  const id = idParam(req);
  await svc.addNote(req.user, id, req.body.body);
  return afterAction(req, res, id, 'Note added', { refreshList: false });
});

router.post('/threads/:id/tag', async (req, res) => {
  const id = idParam(req);
  await svc.addTag(req.user, id, req.body.tag);
  return afterAction(req, res, id, 'Tag added', { refreshList: false });
});

router.post('/threads/:id/untag', async (req, res) => {
  const id = idParam(req);
  await svc.removeTag(req.user, id, req.body.tag);
  return afterAction(req, res, id, 'Tag removed', { refreshList: false });
});

router.post('/threads/:id/reply', async (req, res) => {
  const id = idParam(req);
  const d = validate(z.object({ body: z.string().trim().min(1, 'Write a message first').max(50000) }), req.body);
  await svc.reply(req.user, id, { body: d.body, quote: req.body.quote === 'on', signature: req.body.signature === 'on' });
  return afterAction(req, res, id, 'Reply sent');
});

router.post('/threads/:id/forward', async (req, res) => {
  const id = idParam(req);
  await svc.forward(req.user, id, { to: req.body.to, note: req.body.note });
  return afterAction(req, res, id, 'Message forwarded', { refreshList: false });
});

router.post('/threads/:id/add-contact', async (req, res) => {
  const id = idParam(req);
  const { lead, result } = await svc.addContact(req.user, id, req.body.email);
  let msg = `${lead.email} saved as a lead`;
  if (result) msg = result.added ? `${lead.email} added to the campaign` : `${lead.email} was not enrolled (already enrolled, suppressed or active elsewhere)`;
  return afterAction(req, res, id, msg, { refreshList: false });
});

router.post('/bulk', async (req, res) => {
  const ids = [].concat(req.body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const action = String(req.body.action || '');
  const status = { read: 'read', unread: 'unread', archive: 'archived' }[action];
  if (!status) throw new HttpError(422, 'Unknown bulk action.');
  const n = await svc.bulkStatus(req.user, ids, status);
  flash(req, 'success', `${n} conversation${n === 1 ? '' : 's'} updated`);
  res.redirect(`/inbox?${new URLSearchParams(filtersFrom(req.query)).toString()}`);
});

module.exports = router;
