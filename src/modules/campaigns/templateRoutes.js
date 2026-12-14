'use strict';
/**
 * Template library (FR-TPL-11), mounted at /templates.
 * Email templates are loadable into the variant editor; snippets are reusable
 * inbox replies. Users see their own + shared templates; admins see all.
 */
const express = require('express');
const { z } = require('zod');
const { db, now, insertId } = require('../../db');
const access = require('../../services/access');
const { HttpError, flash, validate, idParam } = require('../../web/middleware');
const { checkContent } = require('./checks');

const router = express.Router();
const KINDS = ['email', 'snippet'];

const schema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(191),
  kind: z.enum(['email', 'snippet']).default('email'),
  subject: z.string().max(998).optional().default(''),
  body: z.string().max(200000).optional().default(''),
  body_format: z.enum(['text', 'html']).default('text'),
});

function scoped(user) {
  const q = db('templates');
  if (!access.isAdmin(user)) q.where((w) => w.where({ user_id: user.id }).orWhere({ is_shared: 1 }));
  return q;
}

async function loadTemplate(req, { write = false } = {}) {
  const t = await scoped(req.user).where({ 'templates.id': idParam(req) }).first();
  if (!t) throw new HttpError(404, 'Template not found.');
  if (write && !access.isAdmin(req.user) && Number(t.user_id) !== Number(req.user.id)) throw new HttpError(403, 'Only the owner can change this template.');
  return t;
}

router.get('/', async (req, res) => {
  const kind = KINDS.includes(req.query.kind) ? req.query.kind : 'email';
  const q = String(req.query.q || '').trim();
  const query = scoped(req.user).where({ kind }).leftJoin('users as u', 'u.id', 'templates.user_id')
    .select('templates.*', 'u.name as owner_name').orderBy('templates.updated_at', 'desc');
  if (q) query.whereRaw('LOWER(templates.name) LIKE ?', [`%${q.toLowerCase()}%`]);
  const rows = await query;
  const countRows = await scoped(req.user).groupBy('kind').select('kind').count({ n: '*' });
  const counts = Object.fromEntries(countRows.map((r) => [r.kind, Number(r.n)]));
  res.page('templates/index', { title: 'Templates', kind, q, rows, counts, styles: ['/public/css/campaigns.css'] });
});

router.get('/new', (req, res) => {
  if (!access.canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  const kind = KINDS.includes(req.query.kind) ? req.query.kind : 'email';
  res.page('templates/form', { title: 'New template', tpl: { kind, body_format: 'text', name: '', subject: '', body: '', is_shared: 0 }, checks: null, styles: ['/public/css/campaigns.css'] });
});

router.post('/', async (req, res) => {
  if (!access.canWrite(req.user)) throw new HttpError(403, 'Your role is read-only.');
  const d = validate(schema, req.body);
  const t = now();
  await insertId('templates', { ...d, user_id: req.user.id, is_shared: req.body.is_shared === 'on' ? 1 : 0, created_at: t, updated_at: t });
  flash(req, 'success', 'Template saved.');
  res.redirect(`/templates?kind=${d.kind}`);
});

router.get('/:id', async (req, res) => {
  const tpl = await loadTemplate(req);
  const checks = tpl.kind === 'email' ? checkContent({ subject: tpl.subject || '', body: tpl.body || '', format: tpl.body_format }) : null;
  const canEditTpl = access.canWrite(req.user) && (access.isAdmin(req.user) || Number(tpl.user_id) === Number(req.user.id));
  res.page('templates/form', { title: tpl.name, tpl, checks, canEditTpl, styles: ['/public/css/campaigns.css'] });
});

router.post('/:id', async (req, res) => {
  const tpl = await loadTemplate(req, { write: true });
  const d = validate(schema, req.body);
  await db('templates').where({ id: tpl.id }).update({ ...d, is_shared: req.body.is_shared === 'on' ? 1 : 0, updated_at: now() });
  flash(req, 'success', 'Template updated.');
  res.redirect(`/templates/${tpl.id}`);
});

router.post('/:id/delete', async (req, res) => {
  const tpl = await loadTemplate(req, { write: true });
  await db('templates').where({ id: tpl.id }).del();
  flash(req, 'success', 'Template deleted.');
  res.redirect(`/templates?kind=${tpl.kind}`);
});

module.exports = router;
