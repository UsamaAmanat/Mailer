'use strict';
/**
 * In-app notifications (FR-NTF-1), available to every role.
 *   GET  /notifications             list (unread first)
 *   GET  /notifications/:id/open    mark read and go to its link
 *   POST /notifications/:id/read    mark one read
 *   POST /notifications/read-all    mark all read
 */
const express = require('express');
const { db, now } = require('../../db');
const { paginate } = require('../../services/paginate');
const { flash, back, idParam } = require('../../web/middleware');

const router = express.Router();

const TYPE_STYLE = {
  reply_interested: { icon: 'smile', color: 'green' },
  reply_meeting: { icon: 'calendar-check', color: 'teal' },
  mailbox_error: { icon: 'mail-x', color: 'red' },
  blacklist: { icon: 'shield-alert', color: 'red' },
  health_warning: { icon: 'triangle-alert', color: 'amber' },
  campaign_completed: { icon: 'circle-check', color: 'teal' },
  import_done: { icon: 'file-up', color: 'blue' },
  import_failed: { icon: 'file-x', color: 'red' },
  system: { icon: 'info', color: 'blue' },
};

function safeLink(link) {
  const l = String(link || '');
  return l.startsWith('/') && !l.startsWith('//') ? l : '/notifications';
}

router.get('/', async (req, res) => {
  const filter = req.query.filter === 'unread' ? 'unread' : 'all';
  const qb = db('notifications').where({ user_id: req.user.id })
    .orderByRaw('CASE WHEN read_at IS NULL THEN 0 ELSE 1 END').orderBy('created_at', 'desc').orderBy('id', 'desc');
  if (filter === 'unread') qb.whereNull('read_at');
  const p = await paginate(qb, { page: req.query.page, perPage: 30 });
  res.page('notifications/index', { title: 'Notifications', p, filter, typeStyle: TYPE_STYLE, styles: ['/public/css/reports.css'] });
});

router.get('/:id/open', async (req, res) => {
  const n = await db('notifications').where({ id: idParam(req), user_id: req.user.id }).first();
  if (!n) return res.redirect('/notifications');
  if (!n.read_at) await db('notifications').where({ id: n.id }).update({ read_at: now() });
  res.redirect(safeLink(n.link));
});

router.post('/read-all', async (req, res) => {
  const count = await db('notifications').where({ user_id: req.user.id }).whereNull('read_at').update({ read_at: now() });
  if (req.get('HX-Request') === 'true') return res.set('HX-Refresh', 'true').end();
  flash(req, 'success', count ? `${count} notification${count === 1 ? '' : 's'} marked as read.` : 'Nothing new.');
  back(req, res, '/notifications');
});

router.post('/:id/read', async (req, res) => {
  await db('notifications').where({ id: idParam(req), user_id: req.user.id }).whereNull('read_at').update({ read_at: now() });
  back(req, res, '/notifications');
});

module.exports = router;
