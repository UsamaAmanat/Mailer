'use strict';
/**
 * Column mapping for imports (FR-IMP-3/4/15/16).
 *
 * A mapping is an array aligned with the source headers:
 *   [{ header, dest }]  where dest is one of
 *     'std:<field>'            standard lead column
 *     'custom:<key>'           leads.custom_json[key]   (data variable, escaped, not spun)
 *     'content:<key>'          leads.content_json[key]  (trusted template fragment)
 *     'step:<N>:subject|body'  per-lead override -> content_json.__step<N>_<part>
 *     'ignore'
 */
const { normalizeEmail } = require('../../lib/email');

const STANDARD_FIELDS = [
  { key: 'email', label: 'Email' },
  { key: 'first_name', label: 'First name' },
  { key: 'last_name', label: 'Last name' },
  { key: 'company', label: 'Company' },
  { key: 'title', label: 'Job title' },
  { key: 'website', label: 'Website' },
  { key: 'phone', label: 'Phone' },
  { key: 'city', label: 'City' },
  { key: 'country', label: 'Country' },
  { key: 'timezone', label: 'Timezone' },
  { key: 'linkedin_url', label: 'LinkedIn URL' },
];
const STANDARD_KEYS = new Set(STANDARD_FIELDS.map((f) => f.key));
const MAX_STEPS = 10;

/** Reserved keys that must not be used for custom/content fields (system variables). */
const RESERVED = new Set([
  'full_name', 'domain', 'sender_name', 'sender_first_name', 'sender_email', 'signature', 'unsubscribe_url',
  'unsubscribe_link', 'day_of_week', 'greeting_time', 'company_name', 'company_address',
]);

const ALIASES = {
  email: ['email', 'emailaddress', 'e-mail', 'mail', 'workemail', 'businessemail', 'emailid', 'contactemail', 'personemail', 'emails'],
  first_name: ['firstname', 'first', 'givenname', 'fname', 'forename'],
  last_name: ['lastname', 'last', 'surname', 'familyname', 'lname'],
  company: ['company', 'companyname', 'organization', 'organisation', 'org', 'account', 'accountname', 'business', 'employer'],
  title: ['title', 'jobtitle', 'position', 'role', 'designation', 'job'],
  website: ['website', 'url', 'companywebsite', 'companyurl', 'site', 'web', 'homepage', 'companydomain', 'domain'],
  phone: ['phone', 'phonenumber', 'mobile', 'tel', 'telephone', 'mobilephone', 'directphone'],
  city: ['city', 'town', 'locality'],
  country: ['country', 'countrycode', 'nation', 'countryname'],
  timezone: ['timezone', 'tz', 'timezonename', 'zone'],
  linkedin_url: ['linkedin', 'linkedinurl', 'linkedinprofile', 'personlinkedinurl', 'linkedinprofileurl', 'li'],
};
const ALIAS_INDEX = new Map();
for (const [field, list] of Object.entries(ALIASES)) for (const a of list) ALIAS_INDEX.set(a.replace(/[^a-z0-9]/g, ''), field);

const CONTENT_HINT = /(ice ?breaker|opener|opening|personali[sz]|intro|first ?line|custom ?line|snippet|p\.?s\.?$|^ps\b|email ?(content|copy|body)|^body$|^message$|^subject$|^copy$|line ?\d*$)/i;

/** Header -> snake_case key (max 64 chars, ascii). */
function slugKey(header) {
  let k = String(header ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!k) k = 'field';
  if (/^\d/.test(k)) k = `f_${k}`;
  return k.slice(0, 64);
}

function compact(header) {
  return String(header ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Detect step override headers like "step1_subject", "Step 2 Body", "email3 subject", "subject_1". */
function detectOverride(header) {
  const h = String(header ?? '').toLowerCase().trim();
  let m = /^(?:step|email|e-mail|msg|message)\s*[_#-]?\s*(\d{1,2})\s*[_\s-]*\s*(subject|body)$/.exec(h);
  if (!m) {
    const m2 = /^(subject|body)\s*[_\s#-]*\s*(\d{1,2})$/.exec(h);
    if (m2) m = [m2[0], m2[2], m2[1]];
  }
  if (!m) return null;
  const n = parseInt(m[1], 10);
  if (n < 1 || n > MAX_STEPS) return null;
  return `step:${n}:${m[2]}`;
}

/** Suggest a destination for one header. */
function suggestDest(header) {
  const override = detectOverride(header);
  if (override) return override;
  const c = compact(header);
  if (ALIAS_INDEX.has(c)) return `std:${ALIAS_INDEX.get(c)}`;
  if (/email/.test(c) && !/(content|body|copy|subject|status|valid)/.test(c)) return 'std:email';
  const key = slugKey(header);
  if (STANDARD_KEYS.has(key)) return `std:${key}`;
  if (CONTENT_HINT.test(String(header).trim())) return `content:${safeKey(key)}`;
  return `custom:${safeKey(key)}`;
}

function safeKey(key) {
  return RESERVED.has(key) || STANDARD_KEYS.has(key) ? `${key}_field` : key;
}

/** Auto-map all headers; guarantees at most one column per standard field (first wins). */
function autoMap(headers) {
  const usedStd = new Set();
  return headers.map((header) => {
    let dest = suggestDest(header);
    if (dest.startsWith('std:')) {
      const f = dest.slice(4);
      if (usedStd.has(f)) dest = `custom:${safeKey(slugKey(header))}`;
      else usedStd.add(f);
    }
    return { header, dest };
  });
}

/** Parse a destination string. */
function parseDest(dest) {
  const s = String(dest || 'ignore');
  if (s.startsWith('std:') && STANDARD_KEYS.has(s.slice(4))) return { type: 'std', field: s.slice(4) };
  if (s.startsWith('custom:')) return { type: 'custom', key: safeKey(slugKey(s.slice(7))) };
  if (s.startsWith('content:')) return { type: 'content', key: safeKey(slugKey(s.slice(8))) };
  const m = /^step:(\d{1,2}):(subject|body)$/.exec(s);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= MAX_STEPS) return { type: 'override', step: Number(m[1]), part: m[2] };
  return { type: 'ignore' };
}

/**
 * Build a mapping from the mapping form: fields dest_<i> and key_<i> (custom/content key name).
 * @returns {{ mapping: Array<{header:string,dest:string}>, errors: string[] }}
 */
function mappingFromForm(body, headers) {
  const errors = [];
  const usedStd = new Map();
  const mapping = headers.map((header, i) => {
    let dest = String(body[`dest_${i}`] || 'ignore');
    if (dest === 'custom' || dest === 'content') {
      const key = safeKey(slugKey(body[`key_${i}`] || header));
      dest = `${dest}:${key}`;
    }
    const p = parseDest(dest);
    if (p.type === 'std') {
      if (usedStd.has(p.field)) errors.push(`"${STANDARD_FIELDS.find((f) => f.key === p.field).label}" is mapped from more than one column ("${usedStd.get(p.field)}" and "${header}").`);
      usedStd.set(p.field, header);
    }
    return { header, dest: p.type === 'ignore' ? 'ignore' : normalizeDest(p) };
  });
  if (!usedStd.has('email')) errors.push('Map one column to Email — it is required.');
  return { mapping, errors };
}

function normalizeDest(p) {
  if (p.type === 'std') return `std:${p.field}`;
  if (p.type === 'custom') return `custom:${p.key}`;
  if (p.type === 'content') return `content:${p.key}`;
  if (p.type === 'override') return `step:${p.step}:${p.part}`;
  return 'ignore';
}

/**
 * Apply a mapping to one row.
 * @returns {{ email: string, std: object, custom: object, content: object }}
 */
function mapRow(row, mapping) {
  const out = { email: '', std: {}, custom: {}, content: {} };
  mapping.forEach((m, i) => {
    const p = parseDest(m.dest);
    const raw = row[i];
    const val = raw === undefined || raw === null ? '' : String(raw).trim();
    if (p.type === 'std') {
      if (p.field === 'email') out.email = normalizeEmail(val.split(/[,;\s]+/)[0] || '');
      else if (val) out.std[p.field] = val.slice(0, p.field === 'website' || p.field === 'linkedin_url' ? 255 : 191);
    } else if (p.type === 'custom') {
      if (val) out.custom[p.key] = val;
    } else if (p.type === 'content') {
      if (val) out.content[p.key] = val;
    } else if (p.type === 'override') {
      if (val) out.content[`__step${p.step}_${p.part}`] = val;
    }
  });
  return out;
}

/** Fields to register in lead_fields for a mapping. */
function fieldsFromMapping(mapping) {
  const out = [];
  for (const m of mapping) {
    const p = parseDest(m.dest);
    if (p.type === 'custom' || p.type === 'content') out.push({ key: p.key, label: m.header, kind: p.type });
  }
  return out;
}

/** Apply a saved preset ({ [header]: dest }) to new headers, falling back to auto-mapping. */
function applyPreset(headers, presetMap) {
  const auto = autoMap(headers);
  const byLower = new Map(Object.entries(presetMap || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return auto.map((a) => (byLower.has(a.header.toLowerCase()) ? { header: a.header, dest: byLower.get(a.header.toLowerCase()) } : a));
}

/** Options for the destination <select> (grouped). */
function destinationOptions() {
  const steps = [];
  for (let n = 1; n <= MAX_STEPS; n++) {
    steps.push({ value: `step:${n}:subject`, label: `Step ${n} subject` });
    steps.push({ value: `step:${n}:body`, label: `Step ${n} body` });
  }
  return { standard: STANDARD_FIELDS, steps, MAX_STEPS };
}

module.exports = {
  STANDARD_FIELDS, STANDARD_KEYS, RESERVED, slugKey, suggestDest, autoMap, parseDest, mappingFromForm,
  mapRow, fieldsFromMapping, applyPreset, destinationOptions, detectOverride,
};
