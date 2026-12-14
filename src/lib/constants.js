'use strict';
/** Shared enums, labels, and default settings. Single source of truth. */

const ROLES = ['admin', 'member', 'viewer'];

const CAMPAIGN_STATUS = ['draft', 'scheduled', 'active', 'paused', 'completed', 'archived'];

const ENROLLMENT_STATUS = [
  'pending', 'active', 'waiting', 'paused_manual', 'paused_ooo', 'completed',
  'replied', 'bounced', 'unsubscribed', 'meeting_booked', 'stopped', 'error',
];
/** Statuses in which the engine keeps processing a lead. */
const ENROLLMENT_LIVE = ['pending', 'active', 'waiting'];
/** Paused statuses (can be resumed). */
const ENROLLMENT_PAUSED = ['paused_manual', 'paused_ooo'];
/** Terminal statuses. */
const ENROLLMENT_FINAL = ['completed', 'replied', 'bounced', 'unsubscribed', 'meeting_booked', 'stopped'];

const MESSAGE_STATUS = ['queued', 'sending', 'sent', 'failed', 'uncertain', 'cancelled'];

const MAILBOX_STATUS = ['active', 'paused', 'warming', 'error', 'disabled'];

const NODE_TYPES = ['email', 'wait', 'condition', 'action', 'end'];

/** Reply categories (FR-CAT-1). `positive` counts toward positive reply rate. */
const CATEGORIES = [
  { key: 'interested', label: 'Interested', color: 'green', positive: true },
  { key: 'meeting', label: 'Meeting', color: 'teal', positive: true },
  { key: 'not_interested', label: 'Not interested', color: 'red' },
  { key: 'not_now', label: 'Not now', color: 'amber' },
  { key: 'wrong_person', label: 'Wrong person / referral', color: 'purple' },
  { key: 'unsubscribe', label: 'Unsubscribe request', color: 'red' },
  { key: 'ooo', label: 'Out of office', color: 'gray' },
  { key: 'auto_reply', label: 'Auto-reply', color: 'gray' },
  { key: 'left_company', label: 'Left company', color: 'gray' },
  { key: 'bounce', label: 'Bounce', color: 'red' },
  { key: 'uncategorized', label: 'Uncategorized', color: 'blue' },
];
const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
const POSITIVE_CATEGORIES = CATEGORIES.filter((c) => c.positive).map((c) => c.key);

/** Badge colors for statuses across the app (used by the h.badge helper). */
const STATUS_COLORS = {
  // campaigns
  draft: 'gray', scheduled: 'blue', active: 'green', paused: 'amber', completed: 'teal', archived: 'gray',
  // enrollments
  pending: 'gray', waiting: 'blue', paused_manual: 'amber', paused_ooo: 'amber', replied: 'green',
  bounced: 'red', unsubscribed: 'red', meeting_booked: 'teal', stopped: 'gray', error: 'red',
  // messages
  queued: 'gray', sending: 'blue', sent: 'green', failed: 'red', uncertain: 'amber', cancelled: 'gray',
  // mailboxes
  warming: 'purple', disabled: 'gray',
  // validation
  valid: 'green', risky: 'amber', invalid: 'red', unknown: 'gray',
  // imports/jobs
  uploaded: 'gray', processing: 'blue', done: 'green', running: 'blue', ok: 'green', skipped: 'gray',
  // threads
  unread: 'blue', read: 'gray',
};

const STATUS_LABELS = {
  paused_manual: 'Paused', paused_ooo: 'Paused (OOO)', meeting_booked: 'Meeting booked',
};

/**
 * Default campaign settings (stored in campaigns.settings_json, merged over these).
 * Every consumer must read settings via campaignSettings(campaign) in services/campaignSettings.js.
 */
const DEFAULT_CAMPAIGN_SETTINGS = {
  timezone_mode: 'lead',          // 'lead' | 'fixed'
  timezone: 'UTC',                // fixed zone, and fallback for leads without a zone
  schedule: {
    days: [1, 2, 3, 4, 5],        // ISO weekdays, 1 = Monday ... 7 = Sunday
    windows: [{ start: '09:00', end: '17:00' }],
    blackout_dates: [],           // ['YYYY-MM-DD']
    start_jitter_min: 45,         // random offset after window opening
  },
  daily_new_leads: 0,             // 0 = unlimited (bounded by mailbox caps)
  ramp: { enabled: false, start: 10, step: 5 },
  stop_on_reply: true,
  stop_company_on_reply: false,
  ooo_action: 'pause',            // 'pause' | 'ignore' | 'stop'
  ooo_default_days: 7,
  missing_var_policy: 'skip',     // 'skip' | 'empty'
  validation_policy: 'valid_risky', // 'valid_only' | 'valid_risky' | 'not_invalid'
  validate_before_send: true,
  track_opens: false,
  track_clicks: false,
  unsubscribe_required: true,
  unsubscribe_text: 'Unsubscribe',
  list_unsubscribe_header: true,
  append_signature: true,
  sticky_unavailable: 'hold',     // 'hold' | 'reassign'
  recipient_domain_daily_cap: 10, // 0 = unlimited
  cc: '',
  bcc: '',
  soft_bounce_limit: 3,
  skip_if_in_other_campaign: true,
  ab_auto_winner: { enabled: false, metric: 'reply_rate', min_sample: 100, max_sample: 500, confidence: 0.9 },
  footer: '',                     // optional text appended to every email
};

/** Default config per node type (stored in sequence_nodes.config_json). */
const DEFAULT_NODE_CONFIG = {
  email: { step_number: 1, thread_mode: 'new', body_format: 'text', track_opens: null, track_clicks: null },
  wait: { amount: 3, unit: 'days', business_days: true },
  condition: {
    kind: 'opened',               // opened | clicked | replied | field | tag | reply_category
    ref_node_id: null,            // email node the event refers to (null = any previous email)
    url_contains: '',
    field: '', op: 'not_empty', value: '',
    tag: '',
    category: '',
    window_amount: 2, window_unit: 'days',
    mode: 'immediate',            // immediate | end
    count_bots: false,
  },
  action: { kind: 'add_tag', value: '', campaign_id: null },
  end: {},
};

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'hotmail.com', 'hotmail.co.uk',
  'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me',
  'protonmail.com', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'yandex.com', 'yandex.ru',
  'zoho.com', 'qq.com', '163.com', '126.com', 'mail.ru', 'fastmail.com', 'hey.com', 'tutanota.com',
]);

const ROLE_LOCAL_PARTS = new Set([
  'info', 'admin', 'administrator', 'support', 'sales', 'contact', 'hello', 'help', 'office', 'team',
  'marketing', 'billing', 'accounts', 'accounting', 'hr', 'jobs', 'careers', 'enquiries', 'inquiries',
  'noreply', 'no-reply', 'donotreply', 'postmaster', 'webmaster', 'abuse', 'security', 'privacy',
  'legal', 'press', 'media', 'service', 'customerservice', 'feedback', 'mail', 'all', 'everyone',
]);

module.exports = {
  ROLES, CAMPAIGN_STATUS, ENROLLMENT_STATUS, ENROLLMENT_LIVE, ENROLLMENT_PAUSED, ENROLLMENT_FINAL,
  MESSAGE_STATUS, MAILBOX_STATUS, NODE_TYPES, CATEGORIES, CATEGORY_MAP, POSITIVE_CATEGORIES,
  STATUS_COLORS, STATUS_LABELS, DEFAULT_CAMPAIGN_SETTINGS, DEFAULT_NODE_CONFIG,
  FREE_MAIL_DOMAINS, ROLE_LOCAL_PARTS,
};
