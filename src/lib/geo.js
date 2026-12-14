'use strict';
/**
 * Timezone resolution for leads (FR-IMP-14): explicit IANA zone -> country
 * (+ US/CA/AU state where available) -> default.
 */
const { validZone } = require('./schedule');

const COUNTRY_TZ = {
  US: 'America/New_York', CA: 'America/Toronto', MX: 'America/Mexico_City', BR: 'America/Sao_Paulo',
  AR: 'America/Argentina/Buenos_Aires', CL: 'America/Santiago', CO: 'America/Bogota', PE: 'America/Lima',
  GB: 'Europe/London', IE: 'Europe/Dublin', PT: 'Europe/Lisbon', ES: 'Europe/Madrid', FR: 'Europe/Paris',
  BE: 'Europe/Brussels', NL: 'Europe/Amsterdam', LU: 'Europe/Luxembourg', DE: 'Europe/Berlin', CH: 'Europe/Zurich',
  AT: 'Europe/Vienna', IT: 'Europe/Rome', DK: 'Europe/Copenhagen', NO: 'Europe/Oslo', SE: 'Europe/Stockholm',
  FI: 'Europe/Helsinki', PL: 'Europe/Warsaw', CZ: 'Europe/Prague', SK: 'Europe/Bratislava', HU: 'Europe/Budapest',
  RO: 'Europe/Bucharest', BG: 'Europe/Sofia', GR: 'Europe/Athens', TR: 'Europe/Istanbul', UA: 'Europe/Kyiv',
  RU: 'Europe/Moscow', EE: 'Europe/Tallinn', LV: 'Europe/Riga', LT: 'Europe/Vilnius', HR: 'Europe/Zagreb',
  SI: 'Europe/Ljubljana', RS: 'Europe/Belgrade', IS: 'Atlantic/Reykjavik', CY: 'Asia/Nicosia', MT: 'Europe/Malta',
  AE: 'Asia/Dubai', SA: 'Asia/Riyadh', QA: 'Asia/Qatar', KW: 'Asia/Kuwait', BH: 'Asia/Bahrain', OM: 'Asia/Muscat',
  IL: 'Asia/Jerusalem', JO: 'Asia/Amman', LB: 'Asia/Beirut', EG: 'Africa/Cairo', MA: 'Africa/Casablanca',
  NG: 'Africa/Lagos', KE: 'Africa/Nairobi', ZA: 'Africa/Johannesburg', GH: 'Africa/Accra', TN: 'Africa/Tunis',
  PK: 'Asia/Karachi', IN: 'Asia/Kolkata', BD: 'Asia/Dhaka', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu',
  CN: 'Asia/Shanghai', HK: 'Asia/Hong_Kong', TW: 'Asia/Taipei', JP: 'Asia/Tokyo', KR: 'Asia/Seoul',
  SG: 'Asia/Singapore', MY: 'Asia/Kuala_Lumpur', TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', PH: 'Asia/Manila',
  ID: 'Asia/Jakarta', AU: 'Australia/Sydney', NZ: 'Pacific/Auckland', KZ: 'Asia/Almaty', UZ: 'Asia/Tashkent',
};

const COUNTRY_NAMES = {
  'united states': 'US', usa: 'US', 'u.s.': 'US', 'u.s.a.': 'US', america: 'US', 'united states of america': 'US',
  canada: 'CA', mexico: 'MX', brazil: 'BR', argentina: 'AR', chile: 'CL', colombia: 'CO', peru: 'PE',
  'united kingdom': 'GB', uk: 'GB', england: 'GB', scotland: 'GB', wales: 'GB', 'great britain': 'GB', britain: 'GB',
  ireland: 'IE', portugal: 'PT', spain: 'ES', france: 'FR', belgium: 'BE', netherlands: 'NL', holland: 'NL',
  'the netherlands': 'NL', luxembourg: 'LU', germany: 'DE', deutschland: 'DE', switzerland: 'CH', austria: 'AT',
  italy: 'IT', denmark: 'DK', norway: 'NO', sweden: 'SE', finland: 'FI', poland: 'PL', czechia: 'CZ',
  'czech republic': 'CZ', slovakia: 'SK', hungary: 'HU', romania: 'RO', bulgaria: 'BG', greece: 'GR',
  turkey: 'TR', 'türkiye': 'TR', turkiye: 'TR', ukraine: 'UA', russia: 'RU', estonia: 'EE', latvia: 'LV',
  lithuania: 'LT', croatia: 'HR', slovenia: 'SI', serbia: 'RS', iceland: 'IS', cyprus: 'CY', malta: 'MT',
  'united arab emirates': 'AE', uae: 'AE', 'saudi arabia': 'SA', ksa: 'SA', qatar: 'QA', kuwait: 'KW',
  bahrain: 'BH', oman: 'OM', israel: 'IL', jordan: 'JO', lebanon: 'LB', egypt: 'EG', morocco: 'MA',
  nigeria: 'NG', kenya: 'KE', 'south africa': 'ZA', ghana: 'GH', tunisia: 'TN', pakistan: 'PK', india: 'IN',
  bangladesh: 'BD', 'sri lanka': 'LK', nepal: 'NP', china: 'CN', 'hong kong': 'HK', taiwan: 'TW', japan: 'JP',
  'south korea': 'KR', korea: 'KR', singapore: 'SG', malaysia: 'MY', thailand: 'TH', vietnam: 'VN',
  'viet nam': 'VN', philippines: 'PH', indonesia: 'ID', australia: 'AU', 'new zealand': 'NZ',
  kazakhstan: 'KZ', uzbekistan: 'UZ',
};

const US_STATE_TZ = {
  // Eastern
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York',
  ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', NH: 'America/New_York', NJ: 'America/New_York',
  NY: 'America/New_York', NC: 'America/New_York', OH: 'America/New_York', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', VT: 'America/New_York', VA: 'America/New_York', WV: 'America/New_York', MI: 'America/Detroit',
  IN: 'America/Indiana/Indianapolis', KY: 'America/New_York',
  // Central
  AL: 'America/Chicago', AR: 'America/Chicago', IL: 'America/Chicago', IA: 'America/Chicago', KS: 'America/Chicago',
  LA: 'America/Chicago', MN: 'America/Chicago', MS: 'America/Chicago', MO: 'America/Chicago', NE: 'America/Chicago',
  ND: 'America/Chicago', OK: 'America/Chicago', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago',
  WI: 'America/Chicago',
  // Mountain
  AZ: 'America/Phoenix', CO: 'America/Denver', ID: 'America/Boise', MT: 'America/Denver', NM: 'America/Denver',
  UT: 'America/Denver', WY: 'America/Denver',
  // Pacific & others
  CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles', WA: 'America/Los_Angeles',
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
};

const CA_PROVINCE_TZ = {
  BC: 'America/Vancouver', AB: 'America/Edmonton', SK: 'America/Regina', MB: 'America/Winnipeg', ON: 'America/Toronto',
  QC: 'America/Toronto', NB: 'America/Halifax', NS: 'America/Halifax', PE: 'America/Halifax', NL: 'America/St_Johns',
  YT: 'America/Whitehorse', NT: 'America/Edmonton', NU: 'America/Iqaluit',
};

const AU_STATE_TZ = {
  NSW: 'Australia/Sydney', ACT: 'Australia/Sydney', VIC: 'Australia/Melbourne', QLD: 'Australia/Brisbane',
  SA: 'Australia/Adelaide', WA: 'Australia/Perth', TAS: 'Australia/Hobart', NT: 'Australia/Darwin',
};

/** Normalize a free-text country to ISO-3166 alpha-2 (or null). */
function countryCode(country) {
  const c = String(country ?? '').trim();
  if (!c) return null;
  if (/^[A-Za-z]{2}$/.test(c)) return c.toUpperCase() === 'UK' ? 'GB' : c.toUpperCase();
  return COUNTRY_NAMES[c.toLowerCase()] || null;
}

/**
 * Resolve a lead's timezone.
 * @returns {{ timezone: string|null, source: 'column'|'country'|'default' }}
 */
function resolveTimezone({ timezone, country, state } = {}, fallback = null) {
  if (validZone(timezone)) return { timezone, source: 'column' };
  const cc = countryCode(country);
  const st = String(state ?? '').trim().toUpperCase();
  if (cc === 'US' && US_STATE_TZ[st]) return { timezone: US_STATE_TZ[st], source: 'country' };
  if (cc === 'CA' && CA_PROVINCE_TZ[st]) return { timezone: CA_PROVINCE_TZ[st], source: 'country' };
  if (cc === 'AU' && AU_STATE_TZ[st]) return { timezone: AU_STATE_TZ[st], source: 'country' };
  if (cc && COUNTRY_TZ[cc]) return { timezone: COUNTRY_TZ[cc], source: 'country' };
  return { timezone: fallback, source: 'default' };
}

/** Countries that write dates day-first (used for OOO date parsing). */
const MONTH_FIRST_COUNTRIES = new Set(['US', 'PH', 'CA']);

module.exports = { COUNTRY_TZ, countryCode, resolveTimezone, MONTH_FIRST_COUNTRIES };
