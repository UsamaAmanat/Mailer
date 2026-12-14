'use strict';
/**
 * Pure classification helpers for inbound mail (SRS §4.11, §4.13, Appendix C):
 *   parseDsn(parsed)            -> bounce / delivery status details
 *   detectAutoReply(parsed, t)  -> ooo | auto_reply | left_company
 *   extractReturnDate(text, o)  -> epoch ms (start of day, lead tz) or null
 *   stripQuoted(text)           -> new reply text only
 * `parsed` is a mailparser simpleParser() result.
 */
const { DateTime } = require('luxon');
const { normalizeEmail, findEmails } = require('../../lib/email');
const { countryCode, MONTH_FIRST_COUNTRIES } = require('../../lib/geo');
const { zoneOr } = require('../../lib/schedule');

// ------------------------------------------------------------------ header helpers
function header(parsed, name) {
  const v = parsed?.headers?.get ? parsed.headers.get(name.toLowerCase()) : undefined;
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (v.value !== undefined) return String(v.value);
  if (v.text !== undefined) return String(v.text);
  return String(v);
}

function fromAddress(parsed) {
  const a = parsed?.from?.value?.[0];
  return { email: normalizeEmail(a?.address || ''), name: a?.name || '' };
}

function bodyText(parsed) {
  if (parsed?.text) return String(parsed.text);
  if (parsed?.html) return require('../../lib/html').htmlToText(parsed.html);
  return '';
}

// ------------------------------------------------------------------ DSN
const DAEMON_RE = /^(mailer-daemon|postmaster|mail-delivery-subsystem|maildelivery|microsoftexchange[0-9a-f]*|mdaemon|bounce|bounces|nobody)$/i;
const BOUNCE_SUBJECT_RE = /(undeliver|undelivered|delivery status notification|delivery failure|failure notice|mail delivery failed|returned mail|returned to sender|delivery has failed|could not be delivered|non remis|unzustellbar|nicht zugestellt|no se pudo entregar|message not delivered|delivery incomplete|rejected)/i;
const HARD_RE = /(user unknown|unknown user|no such user|no such (mail)?box|mailbox (is )?unavailable|mailbox not found|address rejected|does not exist|doesn't exist|recipient not found|recipient address rejected|invalid recipient|unknown recipient|account (has been )?disabled|account is inactive|address not found|couldn't be found|was not found|unrouteable|unroutable|domain not found|host not found|no mx|5\.1\.1|5\.1\.10|5\.1\.2|5\.1\.3|5\.4\.1|5\.4\.4)/i;
const SOFT_RE = /(mailbox (is )?full|over quota|quota exceeded|insufficient storage|try again later|temporar|greylist|deferred|4\.2\.2|4\.\d\.\d|rate limit|too many)/i;
const DELAY_RE = /(delayed|delivery delayed|still trying|will retry|has not yet been delivered|warning: message)/i;

function parseFields(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (m) {
      const key = m[1].toLowerCase();
      if (!(key in out)) out[key] = m[2].trim();
    }
  }
  return out;
}

function extractMessageIdFrom(text) {
  const m = /^Message-ID:\s*(<[^>\s]+>)/im.exec(String(text || ''));
  return m ? m[1] : null;
}

function statusType(status, diag, text, action) {
  if (/^delayed$/i.test(action || '')) return 'delayed';
  if (status && /^5\./.test(status)) return 'hard';
  if (status && /^4\./.test(status)) return 'soft';
  const hay = `${diag || ''} ${text || ''}`;
  if (DELAY_RE.test(hay) && !HARD_RE.test(hay)) return 'delayed';
  if (HARD_RE.test(hay)) return 'hard';
  if (SOFT_RE.test(hay)) return 'soft';
  return 'hard';
}

/**
 * Detect and parse a bounce / DSN.
 * @returns {{isBounce:boolean, type:'hard'|'soft'|'delayed'|null, status:string|null, recipient:string|null,
 *   diagnostic:string|null, originalMessageId:string|null, action:string|null}}
 */
function parseDsn(parsed, { ownEmail = '' } = {}) {
  const none = { isBounce: false, type: null, status: null, recipient: null, diagnostic: null, originalMessageId: null, action: null };
  const ct = parsed?.headers?.get ? parsed.headers.get('content-type') : null;
  const isReport = !!(ct && /multipart\/report/i.test(ct.value || '') && /delivery-status/i.test(ct.params?.['report-type'] || ''));
  const from = fromAddress(parsed);
  const local = from.email.split('@')[0] || '';
  const subject = String(parsed?.subject || '');
  const text = bodyText(parsed);
  const daemon = DAEMON_RE.test(local);
  const subjectLooks = BOUNCE_SUBJECT_RE.test(subject);
  const atts = parsed?.attachments || [];
  const dsPart = atts.find((a) => /^message\/(global-)?delivery-status$/i.test(a.contentType || ''));
  if (!isReport && !dsPart && !(daemon && (subjectLooks || HARD_RE.test(text) || SOFT_RE.test(text)))) return none;

  let fields = {};
  if (dsPart) {
    // Per-recipient fields follow a blank line after the per-message fields; merge both.
    fields = parseFields(dsPart.content ? dsPart.content.toString('utf8') : '');
  } else {
    const idx = text.search(/^(Final-Recipient|Original-Recipient|Action|Status):/im);
    if (idx >= 0) fields = parseFields(text.slice(idx));
  }

  let recipient = null;
  const fr = fields['final-recipient'] || fields['original-recipient'] || '';
  if (fr) recipient = normalizeEmail(fr.replace(/^[a-z0-9-]+;\s*/i, ''));
  if (!recipient) {
    const xfr = header(parsed, 'x-failed-recipients');
    if (xfr) recipient = normalizeEmail(xfr.split(',')[0]);
  }
  if (!recipient) {
    const own = normalizeEmail(ownEmail);
    const candidates = findEmails(text).filter((e) => e !== own && !DAEMON_RE.test(e.split('@')[0]));
    recipient = candidates[0] || null;
  }

  let status = fields.status ? (/(\d\.\d{1,3}\.\d{1,3})/.exec(fields.status) || [])[1] || null : null;
  if (!status) status = (/\b([45]\.\d{1,3}\.\d{1,3})\b/.exec(text) || [])[1] || null;
  const diagnostic = (fields['diagnostic-code'] || '').replace(/^smtp;\s*/i, '') || null;
  const action = fields.action ? fields.action.toLowerCase() : null;

  let originalMessageId = null;
  for (const a of atts) {
    if (/^(message\/rfc822|text\/rfc822-headers|message\/global-headers|message\/global)$/i.test(a.contentType || '')) {
      originalMessageId = extractMessageIdFrom(a.content ? a.content.toString('utf8') : '');
      if (originalMessageId) break;
    }
  }
  if (!originalMessageId) originalMessageId = extractMessageIdFrom(text);

  const type = statusType(status, diagnostic, text, action);
  return {
    isBounce: true,
    type,
    status,
    recipient,
    diagnostic: diagnostic || (text.match(HARD_RE) || text.match(SOFT_RE) || [null])[0],
    originalMessageId,
    action,
  };
}

// ------------------------------------------------------------------ auto-reply / OOO
const OOO_SUBJECT_RE = /(out of (the )?office|automatic reply|auto(matic)?[- ]?reply|autoreply|auto[- ]?response|away from (the )?office|on (annual )?leave|on vacation|on holiday|abwesenheit|abwesend|außer haus|ausser haus|automatische antwort|réponse automatique|reponse automatique|absence|absent|respuesta automática|respuesta automatica|fuera de la oficina|fuera de oficina|risposta automatica|fuori ufficio|afwezig|automatisch antwoord|frånvaro|fravær)/i;
const OOO_BODY_RE = /(out of (the )?office|i am (currently )?away|i'?m (currently )?away|i am out|i'?m out of|currently out|away from (the |my )?(office|desk)|limited access to (my )?e-?mail|no access to (my )?e-?mail|will (respond|reply|get back to you) (to your (email|message) )?(when|upon|on) (i|my) return|upon my return|on (annual |parental |maternity |paternity |sick )?leave|on vacation|on holiday|bin (derzeit |zurzeit )?(nicht im büro|abwesend|im urlaub)|ich bin (bis|vom)|je suis (actuellement )?absent|en congés?|estoy (fuera|de vacaciones)|fuera de la oficina|sono (fuori|in ferie))/i;
const LEFT_RE = /(no longer (with|at|works|working|employed)|has left (the company|the organi[sz]ation|[a-z]+)|is no longer (with|at|employed)|left the company|this (mail ?box|e-?mail address|address|account) is no longer (monitored|active|in use|valid)|not monitored|no longer monitored|nicht mehr (im unternehmen|bei|tätig)|ne fait plus partie|ya no (trabaja|forma parte))/i;
const TICKET_RE = /(ticket|request (has been )?received|we have received your|thank you for (contacting|your (email|message|inquiry))|this is an automated|do not reply to this|noreply|support request)/i;

/**
 * Detect automated replies. `replyText` should be the stripped body.
 * @returns {{ isAuto:boolean, kind:'ooo'|'auto_reply'|'left_company'|null, reason:string|null }}
 */
function detectAutoReply(parsed, replyText) {
  const subject = String(parsed?.subject || '');
  const text = String(replyText ?? bodyText(parsed));
  const autoSubmitted = header(parsed, 'auto-submitted').toLowerCase();
  const precedence = header(parsed, 'precedence').toLowerCase();
  const strongHeader = (autoSubmitted && autoSubmitted !== 'no')
    || !!header(parsed, 'x-autoreply') || !!header(parsed, 'x-autorespond') || !!header(parsed, 'x-autogenerated')
    || /auto_reply|bulk|junk/.test(precedence)
    || /vacation|autorespond|autoreply/i.test(header(parsed, 'x-mailer'));
  const weakHeader = !!header(parsed, 'x-auto-response-suppress');

  if (LEFT_RE.test(text) || LEFT_RE.test(subject)) return { isAuto: true, kind: 'left_company', reason: 'left_company_text' };
  const oooSubject = OOO_SUBJECT_RE.test(subject);
  const oooBody = OOO_BODY_RE.test(text);
  if (oooSubject || (oooBody && (strongHeader || weakHeader || text.length < 1200))) {
    return { isAuto: true, kind: 'ooo', reason: oooSubject ? 'ooo_subject' : 'ooo_body' };
  }
  if (strongHeader) return { isAuto: true, kind: 'auto_reply', reason: TICKET_RE.test(text) ? 'ticket' : 'auto_header' };
  return { isAuto: false, kind: null, reason: null };
}

// ------------------------------------------------------------------ OOO return date
const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
  // de
  januar: 1, jänner: 1, februar: 2, märz: 3, maerz: 3, mai: 5, juni: 6, juli: 7, oktober: 10, okt: 10, dezember: 12, dez: 12,
  // fr
  janvier: 1, janv: 1, février: 2, fevrier: 2, févr: 2, mars: 3, avril: 4, avr: 4, juin: 6, juillet: 7, juil: 7, août: 8, aout: 8,
  septembre: 9, octobre: 10, novembre: 11, décembre: 12, decembre: 12,
  // es
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10,
  noviembre: 11, diciembre: 12,
};
const WEEKDAYS = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
  montag: 1, dienstag: 2, mittwoch: 3, donnerstag: 4, freitag: 5,
  lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5,
  lunes: 1, martes: 2, miércoles: 3, miercoles: 3, jueves: 4, viernes: 5,
};
const RETURN_KW_RE = /(back|return|returning|until|till|through|thru|from|zurück|zurueck|wieder|bis|ab dem|ab|retour|jusqu'?au|jusqu'?à|de retour|hasta|regreso|regresaré|volveré|de vuelta)/gi;
const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

function candidateDates(text, { zone, monthFirst, now }) {
  const out = [];
  const nowDt = DateTime.fromMillis(now, { zone });
  const push = (idx, y, m, d) => {
    if (!m || !d || m > 12 || d > 31) return;
    let year = y ? (y < 100 ? 2000 + y : y) : nowDt.year;
    let dt = DateTime.fromObject({ year, month: m, day: d }, { zone });
    if (!dt.isValid) return;
    if (!y && dt < nowDt.minus({ days: 2 }).startOf('day')) dt = dt.plus({ years: 1 });
    out.push({ idx, ms: dt.startOf('day').toMillis() });
  };
  const s = text.toLowerCase();
  let m;
  // ISO 2026-12-20
  const iso = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g;
  while ((m = iso.exec(s))) push(m.index, +m[1], +m[2], +m[3]);
  // 15 January (2026) / 15th of January / 15. Januar / le 15 janvier / 15 de enero
  const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|er|\\.)?\\s*(?:of\\s+|de\\s+)?(${MONTH_NAMES})\\.?(?:\\s*(?:de\\s+)?,?\\s*(\\d{4}))?`, 'giu');
  while ((m = dm.exec(s))) push(m.index, m[3] ? +m[3] : null, MONTHS[m[2]], +m[1]);
  // January 15(th)(, 2026)
  const md = new RegExp(`\\b(${MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?\\b`, 'giu');
  while ((m = md.exec(s))) push(m.index, m[3] ? +m[3] : null, MONTHS[m[1]], +m[2]);
  // numeric 12/03(/2026), 15.01.(2026), 3-1
  const num = /\b(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?\.?(?![\d:])/g;
  while ((m = num.exec(s))) {
    let a = +m[1];
    let b = +m[2];
    const y = m[3] ? +m[3] : null;
    if (m[0].includes('.') && !m[3] && !/\.\s*$/.test(m[0]) && /\d\.\d/.test(m[0]) && b > 12) continue; // likely a decimal/version
    let day; let month;
    if (a > 12) { day = a; month = b; } else if (b > 12) { day = b; month = a; } else if (monthFirst) { month = a; day = b; } else { day = a; month = b; }
    push(m.index, y, month, day);
  }
  // weekday names (next occurrence)
  const wd = new RegExp(`\\b(${Object.keys(WEEKDAYS).join('|')})\\b`, 'giu');
  while ((m = wd.exec(s))) {
    const target = WEEKDAYS[m[1]];
    let diff = (target - nowDt.weekday + 7) % 7;
    if (diff === 0) diff = 7;
    out.push({ idx: m.index, ms: nowDt.plus({ days: diff }).startOf('day').toMillis(), weekday: true });
  }
  return out;
}

/**
 * Extract the return date from an out-of-office message.
 * @param {string} text
 * @param {{tz?:string, country?:string, now?:number}} opts
 * @returns {number|null} epoch ms at start of the return day (in tz)
 */
function extractReturnDate(text, { tz, country, now = Date.now() } = {}) {
  const zone = zoneOr(tz, 'UTC');
  const cc = countryCode(country);
  const monthFirst = cc ? MONTH_FIRST_COUNTRIES.has(cc) : false;
  const body = String(text || '').slice(0, 3000);
  const all = candidateDates(body, { zone, monthFirst, now })
    .filter((c) => c.ms >= now - 2 * 86400000 && c.ms <= now + 366 * 86400000);
  if (!all.length) return null;

  const kws = [];
  let k;
  RETURN_KW_RE.lastIndex = 0;
  while ((k = RETURN_KW_RE.exec(body))) kws.push({ idx: k.index, word: k[1].toLowerCase() });

  // Prefer dates right after a "back/return/until" keyword (within 60 chars).
  let best = null;
  for (const kw of kws) {
    if (kw.word === 'from' || kw.word === 'ab') continue;
    const near = all.filter((c) => c.idx > kw.idx && c.idx - kw.idx <= 60).sort((a, b) => a.idx - b.idx);
    if (near.length) {
      // "from X to/until Y" -> the latest date in a range following the keyword
      const cand = near.length > 1 && near[1].idx - near[0].idx < 30 ? near[1] : near[0];
      if (!best || cand.ms > best.ms) best = cand;
    }
  }
  if (best) return best.ms;
  // Otherwise: the latest explicit (non-weekday) future date.
  const explicit = all.filter((c) => !c.weekday);
  const pool = explicit.length ? explicit : all;
  return pool.reduce((a, b) => (b.ms > a.ms ? b : a)).ms;
}

// ------------------------------------------------------------------ quote stripping
const QUOTE_HEADER_RES = [
  /^On\s.{0,200}?wrote:\s*$/im,
  /^On\s.{0,160}\n.{0,120}wrote:\s*$/im,
  /^-{2,}\s*(Original Message|Forwarded message|Ursprüngliche Nachricht|Message d'origine|Mensaje original)\s*-{2,}/im,
  /^_{8,}\s*$/m,
  /^(From|Von|De|Da|Van):\s.+\n(.*\n){0,3}?(Sent|Gesendet|Envoyé|Enviado|Inviato|Date|Datum|To|An|À|Para):\s/im,
  /^Le\s.{0,200}a écrit\s*:\s*$/im,
  /^Am\s.{0,200}schrieb.{0,100}:\s*$/im,
  /^El\s.{0,200}escribió\s*:\s*$/im,
  /^Il\s.{0,200}ha scritto\s*:\s*$/im,
  /^Op\s.{0,200}schreef.{0,100}:\s*$/im,
];
const SIGNATURE_RES = [/^--\s*$/m, /^Sent from my (iPhone|iPad|Android|mobile|Galaxy|BlackBerry).*$/im, /^Get Outlook for (iOS|Android).*$/im, /^Sent from (Mail|Outlook|Yahoo Mail) for .*$/im];

/**
 * Remove quoted history and signatures, returning only the new text.
 * @param {string} text
 * @returns {string}
 */
function stripQuoted(text) {
  let s = String(text || '').replace(/\r\n/g, '\n');
  let cut = s.length;
  for (const re of [...QUOTE_HEADER_RES, ...SIGNATURE_RES]) {
    const m = re.exec(s);
    if (m && m.index < cut && m.index > 0) cut = m.index;
    else if (m && m.index === 0 && re !== QUOTE_HEADER_RES[3]) cut = 0;
  }
  s = s.slice(0, cut);
  s = s.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { parseDsn, detectAutoReply, extractReturnDate, stripQuoted, header, fromAddress, bodyText };
