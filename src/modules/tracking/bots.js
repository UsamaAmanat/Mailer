'use strict';
/**
 * Open/click classification (FR-TRK-3/4):
 *   human         a real person (incl. Gmail/Yahoo image proxies, which fetch on open)
 *   proxy         privacy proxies that prefetch regardless of opening (Apple MPP)
 *   probable_bot  security scanners, link checkers, HEAD requests, hits too soon after sending
 */

const SCANNER_UA = /barracuda|mimecast|proofpoint|symantec|messagelabs|trend ?micro|forcepoint|zscaler|fortiguard|fortinet|sophos|bitdefender|kaspersky|ironport|cisco|safelinks|microsoft office|ms-office|outlook-ios-linkpreview|skypeuripreview|python-requests|python-urllib|aiohttp|curl\/|wget|go-http-client|java\/|okhttp|apache-httpclient|libwww|httpclient|axios|node-fetch|undici|headless|phantomjs|puppeteer|playwright|bot\b|bot\/|crawler|spider|scanner|preview|checker|slurp|facebookexternalhit|linkedinbot|whatsapp|telegrambot|validator/i;
const HUMAN_PROXY_UA = /GoogleImageProxy|YahooMailProxy|ggpht\.com/i;
const APPLE_PROXY_UA = /^Mozilla\/5\.0$/;

/** Too-fast threshold after the message was sent. */
const MIN_HUMAN_DELAY_MS = 10000;

function isAppleProxy(ua, ip) {
  if (APPLE_PROXY_UA.test(String(ua || '').trim())) return true;
  return /^17\./.test(String(ip || '')); // Apple-owned 17.0.0.0/8
}

/**
 * Classify an open-pixel hit.
 * @param {{ua?:string, ip?:string, method?:string, sentAt?:number, at?:number}} hit
 * @returns {'human'|'proxy'|'probable_bot'}
 */
function classifyOpen({ ua = '', ip = '', method = 'GET', sentAt = null, at = Date.now() } = {}) {
  if (method === 'HEAD') return 'probable_bot';
  if (HUMAN_PROXY_UA.test(ua)) return 'human';
  if (isAppleProxy(ua, ip)) return 'proxy';
  if (!ua || SCANNER_UA.test(ua)) return 'probable_bot';
  if (sentAt && at - Number(sentAt) < MIN_HUMAN_DELAY_MS) return 'probable_bot';
  return 'human';
}

/**
 * Classify a click.
 * @param {{ua?:string, ip?:string, method?:string, sentAt?:number, at?:number, recentOtherLinkClicks?:number}} hit
 *   recentOtherLinkClicks: clicks on *other* links of the same message within the last 2 s
 * @returns {'human'|'probable_bot'}
 */
function classifyClick({ ua = '', method = 'GET', sentAt = null, at = Date.now(), recentOtherLinkClicks = 0 } = {}) {
  if (method === 'HEAD') return 'probable_bot';
  if (!ua || SCANNER_UA.test(ua) || APPLE_PROXY_UA.test(String(ua).trim())) return 'probable_bot';
  if (sentAt && at - Number(sentAt) < MIN_HUMAN_DELAY_MS) return 'probable_bot';
  if (recentOtherLinkClicks > 0) return 'probable_bot';
  return 'human';
}

module.exports = { classifyOpen, classifyClick, isAppleProxy, SCANNER_UA, MIN_HUMAN_DELAY_MS };
