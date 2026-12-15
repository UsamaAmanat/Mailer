#!/usr/bin/env node
'use strict';
/**
 * Read-only health snapshot for troubleshooting. Changes nothing.
 *   node bin/diagnose.js            newest 3 non-archived campaigns
 *   node bin/diagnose.js 12         campaign #12 only
 *
 * Shows: sending settings, campaign status/schedule, attached mailboxes,
 * sequence nodes, every lead's state, latest messages (with SMTP responses),
 * recent worker runs and failed jobs.
 */
const { db } = require('../src/db');

// Piping into `head` closes stdout early; exit quietly instead of crashing with EPIPE.
process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); throw err; });

const ago = (ms) => (ms ? `${Math.round((Date.now() - Number(ms)) / 60000)} min ago` : '-');
const inn = (ms) => (ms ? `${Math.round((Number(ms) - Date.now()) / 60000)} min from now` : '-');

async function campaignReport(c) {
  console.log(`\nCAMPAIGN #${c.id} "${c.name}" status=${c.status} start_at=${inn(c.start_at)}`);
  console.log('  settings:', String(c.settings_json || '').slice(0, 400));
  const mbs = await db('campaign_mailboxes as cm').join('mailboxes as m', 'm.id', 'cm.mailbox_id').where('cm.campaign_id', c.id)
    .select('m.id', 'm.email', 'm.status', 'm.daily_limit', 'm.ramp_enabled', 'm.ramp_start', 'm.ramp_step', 'm.ramp_started_at',
      'm.created_at', 'm.next_send_at', 'm.last_error', 'm.imap_last_sync_at');
  console.log('  MAILBOXES:', mbs.length ? '' : 'NONE  <-- no mailbox attached');
  for (const m of mbs) {
    console.log(`   #${m.id} ${m.email} status=${m.status} limit=${m.daily_limit} ramp=${m.ramp_enabled}(${m.ramp_start}+${m.ramp_step}/day since ${ago(m.ramp_started_at || m.created_at)}) next_send=${inn(m.next_send_at)} imap_sync=${ago(m.imap_last_sync_at)} last_error=${m.last_error || '-'}`);
  }
  const nodes = await db('sequence_nodes').where({ campaign_id: c.id }).orderBy('position');
  console.log('  NODES:', nodes.map((n) => `#${n.id}:${n.type}${n.is_root ? '(root)' : ''}->${n.next_node_id || n.yes_node_id || '-'}`).join('  '));
  const cls = await db('campaign_leads as cl').join('leads as l', 'l.id', 'cl.lead_id').where('cl.campaign_id', c.id)
    .orderBy('cl.id').limit(50)
    .select('l.email', 'l.validation_status', 'l.global_status', 'cl.status', 'cl.current_node_id', 'cl.next_run_at', 'cl.mailbox_id', 'cl.steps_sent', 'cl.stop_reason', 'cl.stop_meta_json');
  console.log(`  LEADS (first ${cls.length}):`);
  for (const x of cls) {
    console.log(`   ${x.email} status=${x.status} node=${x.current_node_id || '-'} sent=${x.steps_sent} next_run=${inn(x.next_run_at)} mailbox=${x.mailbox_id || '-'} valid=${x.validation_status} global=${x.global_status} stop=${x.stop_reason || '-'} ${x.stop_meta_json || ''}`);
  }
  const msgs = await db('outbound_messages').where({ campaign_id: c.id }).orderBy('id', 'desc').limit(10);
  console.log(`  LATEST MESSAGES (${msgs.length}):`);
  for (const m of msgs) {
    console.log(`   #${m.id} ${m.kind} to=${m.to_email} status=${m.status} scheduled=${inn(m.scheduled_at)} sent=${ago(m.sent_at)} attempt=${m.attempt} error=${m.error || '-'} smtp=${String(m.smtp_response || '-').slice(0, 150)}`);
  }
}

(async () => {
  try {
    const s = await db('settings').where({ key: 'sending' }).first();
    console.log('SENDING SETTINGS:', s ? s.value : '(defaults: not paused)');
    const id = Number(process.argv[2]);
    const camps = id
      ? await db('campaigns').where({ id })
      : await db('campaigns').whereNot({ status: 'archived' }).orderBy('id', 'desc').limit(3);
    if (!camps.length) console.log('\nNo campaigns found.');
    for (const c of camps) await campaignReport(c);

    console.log('\nLAST WORKER RUNS:');
    for (const w of ['send', 'inbox', 'maintain', 'health']) {
      const r = await db('worker_runs').where({ worker: w }).orderBy('id', 'desc').first();
      console.log(`  ${w.padEnd(8)} ${r ? `${ago(r.started_at)} status=${r.status} items=${r.items} steps=${r.meta_json} ${r.error ? `error=${r.error}` : ''}` : 'never ran  <-- check the cron job'}`);
    }
    const jobs = await db('jobs').where({ status: 'failed' }).orderBy('id', 'desc').limit(5);
    if (jobs.length) {
      console.log('\nFAILED JOBS:');
      for (const j of jobs) console.log(`  #${j.id} ${j.type}: ${j.last_error || ''}`);
    }
  } catch (err) {
    console.error('Diagnose failed:', err.message);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
})();
