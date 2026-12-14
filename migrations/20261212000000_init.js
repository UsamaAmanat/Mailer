'use strict';
/**
 * Initial schema. Portable MySQL/MariaDB + SQLite:
 *  - timestamps are BIGINT epoch ms (UTC)
 *  - JSON stored in TEXT/MEDIUMTEXT columns (suffix _json)
 *  - booleans are integer 0/1
 *  - unique string columns are <= 191 chars (utf8mb4 index limit on older MySQL)
 */

function stamps(t) {
  t.bigInteger('created_at').notNullable().defaultTo(0);
  t.bigInteger('updated_at').notNullable().defaultTo(0);
}

exports.up = async function up(knex) {
  await knex.schema.createTable('users', (t) => {
    t.bigIncrements('id');
    t.string('email', 191).notNullable().unique();
    t.string('name', 120).notNullable().defaultTo('');
    t.string('password_hash', 100);
    t.string('role', 16).notNullable().defaultTo('member'); // admin | member | viewer
    t.integer('is_owner').notNullable().defaultTo(0);
    t.integer('is_active').notNullable().defaultTo(1);
    t.text('totp_secret_enc');
    t.integer('totp_enabled').notNullable().defaultTo(0);
    t.text('notif_prefs_json');
    t.string('timezone', 64);
    t.bigInteger('last_login_at');
    t.string('invite_token', 64).index();
    t.bigInteger('invite_expires_at');
    t.string('reset_token', 64).index();
    t.bigInteger('reset_expires_at');
    stamps(t);
  });

  await knex.schema.createTable('sessions', (t) => {
    t.string('sid', 128).primary();
    t.text('sess', 'mediumtext').notNullable();
    t.bigInteger('expires').notNullable().index();
  });

  await knex.schema.createTable('settings', (t) => {
    t.string('key', 100).primary();
    t.text('value', 'mediumtext');
    t.bigInteger('updated_at').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('domains', (t) => {
    t.bigIncrements('id');
    t.string('name', 191).notNullable().unique();
    t.string('tracking_host', 191);
    t.string('tracking_verify_token', 64);
    t.bigInteger('tracking_verified_at');
    t.integer('daily_cap').notNullable().defaultTo(0); // 0 = unlimited
    t.string('dkim_selector', 64).notNullable().defaultTo('x');
    t.string('sending_ip', 64);
    t.text('dns_json', 'mediumtext');
    t.integer('health_score');
    t.bigInteger('last_dns_check_at');
    t.text('blacklist_json', 'mediumtext');
    t.bigInteger('last_blacklist_check_at');
    stamps(t);
  });

  await knex.schema.createTable('mailboxes', (t) => {
    t.bigIncrements('id');
    t.bigInteger('domain_id').unsigned().references('id').inTable('domains').onDelete('SET NULL');
    t.string('email', 191).notNullable().unique();
    t.string('display_name', 120).notNullable().defaultTo('');
    t.string('provider', 20).notNullable().defaultTo('smtp'); // directadmin | gmail | smtp | m365
    t.string('smtp_host', 191);
    t.integer('smtp_port');
    t.integer('smtp_secure').notNullable().defaultTo(1);
    t.string('smtp_user', 191);
    t.text('smtp_pass_enc');
    t.string('imap_host', 191);
    t.integer('imap_port');
    t.integer('imap_secure').notNullable().defaultTo(1);
    t.string('imap_user', 191);
    t.text('imap_pass_enc');
    t.string('status', 16).notNullable().defaultTo('warming'); // active | paused | warming | error | disabled
    t.integer('daily_limit').notNullable().defaultTo(30);
    t.integer('min_gap_s').notNullable().defaultTo(90);
    t.integer('max_gap_s').notNullable().defaultTo(240);
    t.integer('weight').notNullable().defaultTo(1);
    t.string('timezone', 64);
    t.text('signature_html');
    t.text('signature_text');
    t.string('reply_to', 191);
    t.integer('save_to_sent').notNullable().defaultTo(0);
    t.integer('ramp_enabled').notNullable().defaultTo(1);
    t.integer('ramp_start').notNullable().defaultTo(5);
    t.integer('ramp_step').notNullable().defaultTo(2);
    t.bigInteger('ramp_started_at');
    t.integer('warmup_enabled').notNullable().defaultTo(0);
    t.integer('warmup_daily_target').notNullable().defaultTo(15);
    t.bigInteger('warmup_started_at');
    t.bigInteger('warming_until');
    t.integer('consecutive_failures').notNullable().defaultTo(0);
    t.text('last_error');
    t.bigInteger('last_error_at');
    t.bigInteger('last_sent_at');
    t.bigInteger('next_send_at');
    t.string('imap_uidvalidity', 32);
    t.bigInteger('imap_last_uid');
    t.string('imap_junk_folder', 120);
    t.string('imap_junk_uidvalidity', 32);
    t.bigInteger('imap_junk_last_uid');
    t.string('imap_sent_folder', 120);
    t.bigInteger('imap_last_sync_at');
    t.text('imap_last_error');
    t.integer('health_score');
    t.bigInteger('created_by');
    stamps(t);
  });

  await knex.schema.createTable('mailbox_users', (t) => {
    t.bigInteger('mailbox_id').unsigned().notNullable().references('id').inTable('mailboxes').onDelete('CASCADE');
    t.bigInteger('user_id').unsigned().notNullable().references('id').inTable('users').onDelete('CASCADE');
    t.primary(['mailbox_id', 'user_id']);
  });

  await knex.schema.createTable('lead_fields', (t) => {
    t.string('key', 64).primary();
    t.string('label', 120).notNullable();
    t.string('kind', 16).notNullable().defaultTo('custom'); // custom | content
    stamps(t);
  });

  await knex.schema.createTable('imports', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').unsigned().references('id').inTable('users').onDelete('SET NULL');
    t.string('source_type', 16).notNullable(); // csv | xlsx | gsheet
    t.string('source_name', 255);
    t.text('source_url');
    t.text('file_path');
    t.text('headers_json', 'mediumtext');
    t.text('sample_json', 'mediumtext');
    t.text('mapping_json', 'mediumtext');
    t.text('options_json');
    t.string('status', 16).notNullable().defaultTo('uploaded'); // uploaded | queued | processing | done | failed
    t.integer('total_rows').notNullable().defaultTo(0);
    t.integer('processed_rows').notNullable().defaultTo(0);
    t.text('totals_json');
    t.text('error_report_path');
    t.text('error');
    t.bigInteger('campaign_id');
    t.string('list_tag', 64);
    t.integer('resync_enabled').notNullable().defaultTo(0);
    t.bigInteger('last_synced_at');
    t.bigInteger('finished_at');
    stamps(t);
  });

  await knex.schema.createTable('import_presets', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').unsigned().references('id').inTable('users').onDelete('CASCADE');
    t.string('name', 120).notNullable();
    t.text('mapping_json', 'mediumtext');
    stamps(t);
  });

  await knex.schema.createTable('leads', (t) => {
    t.bigIncrements('id');
    t.string('email', 191).notNullable().unique();
    t.string('email_domain', 191).notNullable().defaultTo('').index();
    t.string('first_name', 120);
    t.string('last_name', 120);
    t.string('company', 191);
    t.string('title', 191);
    t.string('website', 255);
    t.string('phone', 64);
    t.string('city', 120);
    t.string('country', 120);
    t.string('timezone', 64);
    t.string('timezone_source', 16); // column | country | default
    t.string('linkedin_url', 255);
    t.text('custom_json', 'mediumtext');
    t.text('content_json', 'mediumtext');
    t.string('validation_status', 16).notNullable().defaultTo('unknown').index(); // valid | risky | invalid | unknown
    t.string('validation_reason', 191);
    t.bigInteger('validated_at');
    t.string('global_status', 16).notNullable().defaultTo('active').index(); // active | bounced | unsubscribed | suppressed
    t.bigInteger('owner_user_id').index();
    t.bigInteger('source_import_id');
    stamps(t);
  });

  await knex.schema.createTable('lead_tags', (t) => {
    t.bigInteger('lead_id').unsigned().notNullable().references('id').inTable('leads').onDelete('CASCADE');
    t.string('tag', 64).notNullable().index();
    t.primary(['lead_id', 'tag']);
  });

  await knex.schema.createTable('campaigns', (t) => {
    t.bigIncrements('id');
    t.bigInteger('owner_user_id').index();
    t.string('name', 191).notNullable();
    t.text('description');
    t.string('status', 16).notNullable().defaultTo('draft').index(); // draft | scheduled | active | paused | completed | archived
    t.text('settings_json', 'mediumtext');
    t.bigInteger('start_at');
    t.bigInteger('end_at');
    t.bigInteger('launched_at');
    t.bigInteger('completed_at');
    t.bigInteger('archived_at');
    stamps(t);
  });

  await knex.schema.createTable('campaign_mailboxes', (t) => {
    t.bigInteger('campaign_id').unsigned().notNullable().references('id').inTable('campaigns').onDelete('CASCADE');
    t.bigInteger('mailbox_id').unsigned().notNullable().references('id').inTable('mailboxes').onDelete('CASCADE');
    t.primary(['campaign_id', 'mailbox_id']);
  });

  await knex.schema.createTable('sequence_nodes', (t) => {
    t.bigIncrements('id');
    t.bigInteger('campaign_id').unsigned().notNullable().references('id').inTable('campaigns').onDelete('CASCADE');
    t.string('type', 16).notNullable(); // email | wait | condition | action | end
    t.string('name', 120);
    t.text('config_json');
    t.bigInteger('next_node_id');
    t.bigInteger('yes_node_id');
    t.bigInteger('no_node_id');
    t.integer('position').notNullable().defaultTo(0);
    t.integer('is_root').notNullable().defaultTo(0);
    stamps(t);
    t.index(['campaign_id', 'position'], 'seqnodes_campaign_pos_idx');
  });

  await knex.schema.createTable('step_variants', (t) => {
    t.bigIncrements('id');
    t.bigInteger('node_id').unsigned().notNullable().references('id').inTable('sequence_nodes').onDelete('CASCADE');
    t.string('label', 4).notNullable().defaultTo('A');
    t.text('subject');
    t.text('body', 'mediumtext');
    t.integer('weight').notNullable().defaultTo(1);
    t.integer('is_active').notNullable().defaultTo(1);
    t.integer('is_winner').notNullable().defaultTo(0);
    stamps(t);
    t.index(['node_id'], 'variants_node_idx');
  });

  await knex.schema.createTable('campaign_leads', (t) => {
    t.bigIncrements('id');
    t.bigInteger('campaign_id').unsigned().notNullable().references('id').inTable('campaigns').onDelete('CASCADE');
    t.bigInteger('lead_id').unsigned().notNullable().references('id').inTable('leads').onDelete('CASCADE');
    t.bigInteger('mailbox_id');
    t.string('status', 20).notNullable().defaultTo('pending');
    t.bigInteger('current_node_id');
    t.bigInteger('node_entered_at');
    t.bigInteger('next_run_at');
    t.bigInteger('resume_at');
    t.string('stop_reason', 64);
    t.text('stop_meta_json');
    t.text('thread_subject');
    t.string('thread_message_id', 255);
    t.string('last_message_id', 255);
    t.text('references_text');
    t.text('variant_json');
    t.integer('steps_sent').notNullable().defaultTo(0);
    t.integer('soft_bounces').notNullable().defaultTo(0);
    t.bigInteger('last_sent_at');
    t.bigInteger('first_sent_at');
    t.bigInteger('replied_at');
    t.string('reply_category', 32);
    t.bigInteger('enrolled_at');
    t.bigInteger('completed_at');
    t.bigInteger('enrolled_by');
    stamps(t);
    t.unique(['campaign_id', 'lead_id'], { indexName: 'cl_campaign_lead_uq' });
    t.index(['status', 'next_run_at'], 'cl_status_next_idx');
    t.index(['lead_id'], 'cl_lead_idx');
    t.index(['campaign_id', 'status'], 'cl_campaign_status_idx');
    t.index(['resume_at'], 'cl_resume_idx');
  });

  await knex.schema.createTable('threads', (t) => {
    t.bigIncrements('id');
    t.bigInteger('lead_id').index();
    t.bigInteger('mailbox_id').index();
    t.bigInteger('campaign_id').index();
    t.bigInteger('campaign_lead_id').index();
    t.text('subject');
    t.text('snippet');
    t.string('from_email', 191);
    t.string('from_name', 191);
    t.bigInteger('last_message_at').index();
    t.bigInteger('last_inbound_at');
    t.string('category', 32).index();
    t.string('category_source', 16);
    t.string('status', 16).notNullable().defaultTo('unread').index(); // unread | read | archived
    t.integer('needs_review').notNullable().defaultTo(0);
    t.bigInteger('assigned_user_id').index();
    t.integer('message_count').notNullable().defaultTo(0);
    t.bigInteger('first_replied_at'); // first response by a user from the inbox
    stamps(t);
  });

  await knex.schema.createTable('outbound_messages', (t) => {
    t.bigIncrements('id');
    t.string('msg_ref', 32).notNullable().unique();
    t.string('kind', 16).notNullable().defaultTo('campaign'); // campaign | manual | warmup | test | placement | system
    t.bigInteger('campaign_id').index();
    t.bigInteger('campaign_lead_id').index();
    t.bigInteger('lead_id').index();
    t.bigInteger('thread_id').index();
    t.bigInteger('node_id');
    t.bigInteger('variant_id');
    t.bigInteger('mailbox_id');
    t.bigInteger('user_id');
    t.string('to_email', 191);
    t.string('status', 16).notNullable().defaultTo('queued'); // queued | sending | sent | failed | uncertain | cancelled
    t.integer('is_followup').notNullable().defaultTo(0);
    t.bigInteger('scheduled_at');
    t.bigInteger('claimed_at');
    t.bigInteger('sent_at');
    t.integer('attempt').notNullable().defaultTo(0);
    t.string('message_id_header', 255).index();
    t.string('in_reply_to', 255);
    t.text('references_text');
    t.text('subject');
    t.text('body_html', 'mediumtext');
    t.text('body_text', 'mediumtext');
    t.text('smtp_response');
    t.text('error');
    t.string('bounce_type', 8); // hard | soft
    t.bigInteger('bounced_at');
    t.bigInteger('opened_at');
    t.bigInteger('clicked_at');
    t.bigInteger('replied_at');
    t.integer('track_opens').notNullable().defaultTo(0);
    t.integer('track_clicks').notNullable().defaultTo(0);
    stamps(t);
    t.index(['mailbox_id', 'status', 'scheduled_at'], 'om_mailbox_status_sched_idx');
    t.index(['status', 'scheduled_at'], 'om_status_sched_idx');
    t.index(['mailbox_id', 'sent_at'], 'om_mailbox_sent_idx');
    t.index(['campaign_id', 'sent_at'], 'om_campaign_sent_idx');
  });

  await knex.schema.createTable('tracked_links', (t) => {
    t.bigIncrements('id');
    t.bigInteger('outbound_message_id').unsigned().notNullable().references('id').inTable('outbound_messages').onDelete('CASCADE');
    t.integer('idx').notNullable();
    t.text('url').notNullable();
    t.unique(['outbound_message_id', 'idx'], { indexName: 'tl_msg_idx_uq' });
  });

  await knex.schema.createTable('events', (t) => {
    t.bigIncrements('id');
    t.string('type', 24).notNullable(); // sent | open | click | reply | bounce | soft_bounce | unsubscribe | ooo | auto_reply | meeting | status | note
    t.bigInteger('outbound_message_id');
    t.bigInteger('campaign_lead_id');
    t.bigInteger('lead_id');
    t.bigInteger('campaign_id');
    t.bigInteger('node_id');
    t.bigInteger('variant_id');
    t.bigInteger('mailbox_id');
    t.bigInteger('user_id');
    t.bigInteger('occurred_at').notNullable();
    t.string('ip_hash', 64);
    t.text('user_agent');
    t.string('classification', 16); // human | probable_bot | proxy
    t.text('meta_json');
    t.bigInteger('created_at').notNullable().defaultTo(0);
    t.index(['campaign_id', 'type', 'occurred_at'], 'ev_campaign_type_time_idx');
    t.index(['outbound_message_id', 'type'], 'ev_msg_type_idx');
    t.index(['lead_id', 'occurred_at'], 'ev_lead_time_idx');
    t.index(['type', 'occurred_at'], 'ev_type_time_idx');
  });

  await knex.schema.createTable('inbound_messages', (t) => {
    t.bigIncrements('id');
    t.bigInteger('mailbox_id').notNullable();
    t.bigInteger('thread_id').index();
    t.bigInteger('lead_id').index();
    t.bigInteger('campaign_lead_id').index();
    t.bigInteger('outbound_message_id');
    t.string('folder', 120).notNullable().defaultTo('INBOX');
    t.string('uidvalidity', 32).notNullable().defaultTo('');
    t.bigInteger('uid').notNullable().defaultTo(0);
    t.string('message_id_header', 255).index();
    t.string('in_reply_to', 255);
    t.text('references_text');
    t.string('from_email', 191).index();
    t.string('from_name', 191);
    t.string('to_email', 191);
    t.text('subject');
    t.text('text_body', 'mediumtext');
    t.text('reply_text', 'mediumtext'); // new text only (quotes/signature stripped)
    t.text('html_body', 'mediumtext'); // sanitized
    t.text('headers_json', 'mediumtext');
    t.text('attachments_json');
    t.string('kind', 16).notNullable().defaultTo('reply'); // reply | ooo | auto_reply | left_company | bounce | unmatched | warmup
    t.string('category', 32);
    t.integer('category_confidence');
    t.string('category_source', 16); // rule | user | ai
    t.string('match_confidence', 8); // high | medium | low
    t.string('dsn_status', 16);
    t.string('dsn_recipient', 191);
    t.text('dsn_diagnostic');
    t.bigInteger('ooo_return_at');
    t.bigInteger('received_at');
    t.bigInteger('created_at').notNullable().defaultTo(0);
    t.unique(['mailbox_id', 'folder', 'uidvalidity', 'uid'], { indexName: 'im_mailbox_uid_uq' });
  });

  await knex.schema.createTable('notes', (t) => {
    t.bigIncrements('id');
    t.bigInteger('thread_id').index();
    t.bigInteger('lead_id').index();
    t.bigInteger('user_id');
    t.text('body').notNullable();
    stamps(t);
  });

  await knex.schema.createTable('suppressions', (t) => {
    t.bigIncrements('id');
    t.string('value', 191).notNullable().unique();
    t.string('type', 8).notNullable().defaultTo('email'); // email | domain
    t.string('reason', 32).notNullable().defaultTo('manual'); // unsubscribed | hard_bounce | complaint | manual | reply_request | erased
    t.string('source', 64);
    t.bigInteger('created_by');
    t.bigInteger('created_at').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('validation_cache', (t) => {
    t.string('email', 191).primary();
    t.string('status', 16).notNullable();
    t.string('reason', 191);
    t.string('suggestion', 191);
    t.bigInteger('checked_at').notNullable();
  });

  await knex.schema.createTable('seed_accounts', (t) => {
    t.bigIncrements('id');
    t.string('provider', 20).notNullable(); // gmail | yahoo | outlook | other
    t.string('email', 191).notNullable().unique();
    t.string('imap_host', 191);
    t.integer('imap_port').notNullable().defaultTo(993);
    t.integer('imap_secure').notNullable().defaultTo(1);
    t.string('imap_user', 191);
    t.text('imap_pass_enc');
    t.string('purpose', 16).notNullable().defaultTo('both'); // warmup | placement | both
    t.integer('is_active').notNullable().defaultTo(1);
    t.text('last_error');
    stamps(t);
  });

  await knex.schema.createTable('warmup_messages', (t) => {
    t.bigIncrements('id');
    t.bigInteger('from_mailbox_id').notNullable().index();
    t.bigInteger('to_mailbox_id');
    t.bigInteger('to_seed_id');
    t.string('to_email', 191);
    t.string('token', 32).notNullable().unique();
    t.string('message_id_header', 255);
    t.text('subject');
    t.integer('is_reply').notNullable().defaultTo(0);
    t.bigInteger('sent_at');
    t.string('landed_folder', 32); // inbox | spam | missing
    t.bigInteger('checked_at');
    t.bigInteger('opened_at');
    t.integer('rescued_from_spam').notNullable().defaultTo(0);
    t.bigInteger('replied_at');
    t.bigInteger('created_at').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('placement_tests', (t) => {
    t.bigIncrements('id');
    t.bigInteger('mailbox_id').notNullable().index();
    t.bigInteger('campaign_id');
    t.bigInteger('node_id');
    t.string('token', 32).notNullable().unique();
    t.string('status', 16).notNullable().defaultTo('queued'); // queued | sent | collecting | done | failed
    t.text('subject');
    t.text('summary_json');
    t.text('error');
    t.bigInteger('started_at');
    t.bigInteger('finished_at');
    t.bigInteger('created_by');
    t.bigInteger('created_at').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('placement_results', (t) => {
    t.bigIncrements('id');
    t.bigInteger('test_id').unsigned().notNullable().references('id').inTable('placement_tests').onDelete('CASCADE');
    t.bigInteger('seed_id').notNullable();
    t.string('provider', 20);
    t.string('folder', 32); // inbox | promotions | updates | spam | missing
    t.text('auth_json');
    t.bigInteger('found_at');
  });

  await knex.schema.createTable('dns_checks', (t) => {
    t.bigIncrements('id');
    t.bigInteger('domain_id').notNullable().index();
    t.text('results_json', 'mediumtext');
    t.integer('score');
    t.bigInteger('checked_at').notNullable();
  });

  await knex.schema.createTable('blacklist_checks', (t) => {
    t.bigIncrements('id');
    t.string('target', 191).notNullable();
    t.string('target_type', 8).notNullable(); // ip | domain
    t.string('list', 64).notNullable();
    t.integer('listed').notNullable().defaultTo(0);
    t.string('response', 191);
    t.bigInteger('checked_at').notNullable();
    t.index(['target', 'checked_at'], 'bl_target_time_idx');
  });

  await knex.schema.createTable('daily_stats', (t) => {
    t.bigIncrements('id');
    t.string('day', 10).notNullable(); // YYYY-MM-DD (UTC)
    t.bigInteger('campaign_id').notNullable().defaultTo(0);
    t.bigInteger('node_id').notNullable().defaultTo(0);
    t.bigInteger('variant_id').notNullable().defaultTo(0);
    t.bigInteger('mailbox_id').notNullable().defaultTo(0);
    t.bigInteger('user_id').notNullable().defaultTo(0);
    t.integer('sent').notNullable().defaultTo(0);
    t.integer('bounced').notNullable().defaultTo(0);
    t.integer('opens').notNullable().defaultTo(0);
    t.integer('opens_proxy').notNullable().defaultTo(0);
    t.integer('clicks').notNullable().defaultTo(0);
    t.integer('replies').notNullable().defaultTo(0);
    t.integer('positive').notNullable().defaultTo(0);
    t.integer('unsubscribes').notNullable().defaultTo(0);
    t.integer('meetings').notNullable().defaultTo(0);
    t.unique(['day', 'campaign_id', 'node_id', 'variant_id', 'mailbox_id'], { indexName: 'ds_dim_uq' });
    t.index(['day'], 'ds_day_idx');
  });

  await knex.schema.createTable('templates', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').index();
    t.string('kind', 16).notNullable().defaultTo('email'); // email | snippet
    t.string('name', 191).notNullable();
    t.text('subject');
    t.text('body', 'mediumtext');
    t.string('body_format', 8).notNullable().defaultTo('text');
    t.integer('is_shared').notNullable().defaultTo(0);
    stamps(t);
  });

  await knex.schema.createTable('notifications', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').notNullable();
    t.string('type', 32).notNullable();
    t.string('title', 255).notNullable();
    t.text('body');
    t.string('link', 255);
    t.bigInteger('read_at');
    t.bigInteger('created_at').notNullable().defaultTo(0);
    t.index(['user_id', 'read_at'], 'notif_user_read_idx');
  });

  await knex.schema.createTable('webhooks', (t) => {
    t.bigIncrements('id');
    t.string('name', 120);
    t.text('url').notNullable();
    t.text('secret_enc');
    t.text('events_json');
    t.integer('is_active').notNullable().defaultTo(1);
    t.string('last_status', 32);
    t.text('last_error');
    t.bigInteger('last_called_at');
    t.bigInteger('created_by');
    stamps(t);
  });

  await knex.schema.createTable('audit_log', (t) => {
    t.bigIncrements('id');
    t.bigInteger('user_id').index();
    t.string('action', 64).notNullable();
    t.string('entity', 32);
    t.bigInteger('entity_id');
    t.string('ip', 64);
    t.text('meta_json');
    t.bigInteger('created_at').notNullable().defaultTo(0).index();
  });

  await knex.schema.createTable('worker_runs', (t) => {
    t.bigIncrements('id');
    t.string('worker', 32).notNullable();
    t.bigInteger('started_at').notNullable();
    t.bigInteger('finished_at');
    t.integer('duration_ms');
    t.integer('items').notNullable().defaultTo(0);
    t.string('status', 16).notNullable().defaultTo('running'); // running | ok | error | skipped
    t.text('error');
    t.text('meta_json');
    t.index(['worker', 'started_at'], 'wr_worker_time_idx');
  });

  await knex.schema.createTable('worker_locks', (t) => {
    t.string('name', 64).primary();
    t.string('owner', 64);
    t.bigInteger('locked_until').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('jobs', (t) => {
    t.bigIncrements('id');
    t.string('type', 48).notNullable();
    t.text('payload_json', 'mediumtext');
    t.string('status', 16).notNullable().defaultTo('queued'); // queued | running | done | failed
    t.bigInteger('run_at').notNullable().defaultTo(0);
    t.integer('attempts').notNullable().defaultTo(0);
    t.integer('max_attempts').notNullable().defaultTo(3);
    t.text('last_error');
    t.text('result_json');
    t.bigInteger('locked_at');
    t.bigInteger('finished_at');
    t.bigInteger('created_at').notNullable().defaultTo(0);
    t.index(['status', 'run_at'], 'jobs_status_run_idx');
  });
};

exports.down = async function down(knex) {
  const tables = [
    'jobs', 'worker_locks', 'worker_runs', 'audit_log', 'webhooks', 'notifications', 'templates',
    'daily_stats', 'blacklist_checks', 'dns_checks', 'placement_results', 'placement_tests',
    'warmup_messages', 'seed_accounts', 'validation_cache', 'suppressions', 'notes',
    'inbound_messages', 'events', 'tracked_links', 'outbound_messages', 'threads', 'campaign_leads',
    'step_variants', 'sequence_nodes', 'campaign_mailboxes', 'campaigns', 'lead_tags', 'leads',
    'import_presets', 'imports', 'lead_fields', 'mailbox_users', 'mailboxes', 'domains', 'settings',
    'sessions', 'users',
  ];
  for (const t of tables) await knex.schema.dropTableIfExists(t);
};
