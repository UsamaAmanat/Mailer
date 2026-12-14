'use strict';
/**
 * Encryption for stored secrets (AES-256-GCM) and misc random/HMAC helpers.
 */
const crypto = require('crypto');
const config = require('../config');

const KEY = crypto.createHash('sha256').update(String(config.secrets.encKey)).digest();

/** Encrypt a UTF-8 string -> "v1:<base64(iv|tag|ciphertext)>". */
function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1:' + Buffer.concat([iv, tag, ct]).toString('base64');
}

/** Decrypt a value produced by encrypt(). Returns null when empty/invalid. */
function decrypt(blob) {
  if (!blob || typeof blob !== 'string' || !blob.startsWith('v1:')) return null;
  try {
    const raw = Buffer.from(blob.slice(3), 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ct = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Random alphanumeric string (unbiased). */
function randomAlnum(len = 16) {
  let out = '';
  while (out.length < len) {
    const bytes = crypto.randomBytes(len * 2);
    for (const b of bytes) {
      if (b < 248) out += ALNUM[b % 62]; // 248 = 62*4, rejection sampling
      if (out.length === len) break;
    }
  }
  return out;
}

/** URL-safe random token. */
function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** HMAC-SHA256 hex using a purpose-specific key derived from the tracking secret. */
function hmac(data, purpose = 'generic') {
  return crypto.createHmac('sha256', `${config.secrets.tracking}:${purpose}`).update(String(data)).digest('hex');
}

/** Privacy-preserving IP hash (FR-TRK-3 / CMP-3). */
function hashIp(ip) {
  if (!ip) return null;
  return hmac(ip, 'ip').slice(0, 32);
}

/** Constant-time string compare. */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = { encrypt, decrypt, randomAlnum, randomToken, hmac, hashIp, safeEqual };
