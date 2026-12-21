/**
 * ratelimit.js — per-address request limits, kept in this process's memory.
 *
 * The address is req.ip, which is the real client only when TRUST_PROXY says how
 * many proxies sit in front (otherwise a proxy's own address would be shared by
 * everyone, and a forged X-Forwarded-For would be believed). One server process
 * is assumed; with several, each counts on its own.
 *
 * Sign-in has a second, per-account delay in the database (accounts.claimAttempt).
 */

'use strict';

const WINDOW_MIN = 60_000;

// name → { max per window, window length }
const LIMITS = {
  general: { max: 600, windowMs: WINDOW_MIN },            // any API call
  signin: { max: 20, windowMs: 10 * WINDOW_MIN },         // sign in, sign up, reset, single sign-on start
  invite: { max: 30, windowMs: 10 * WINDOW_MIN },         // invite and household links
  pairing: { max: 30, windowMs: 10 * WINDOW_MIN },        // pairing codes and PINs
  share: { max: 30, windowMs: 10 * WINDOW_MIN },          // making a share link
  publicShare: { max: 120, windowMs: WINDOW_MIN },        // opening shared pages and their photos
  import: { max: 10, windowMs: 60 * WINDOW_MIN },         // uploading an export
};

const buckets = new Map(); // "name|address" → { count, resetAt }
let calls = 0;

/** One bucket per person: IPv6 addresses are grouped by their /64, as one person holds a whole /64. */
function addressOf(req) {
  const ip = String(req.ip || '').replace(/^::ffff:/, '');
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}

const enabled = () => !/^(off|0|false|no)$/i.test((process.env.RATE_LIMITS || '').trim());

/** Count one request against `name`; returns seconds to wait when it is over the limit, else 0. */
function hit(name, address, now = Date.now()) {
  const { max, windowMs } = LIMITS[name];
  if (++calls % 1000 === 0 || buckets.size > 50_000) {
    for (const [key, b] of buckets) if (b.resetAt <= now) buckets.delete(key);
  }
  const key = `${name}|${address}`;
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) { bucket = { count: 0, resetAt: now + windowMs }; buckets.set(key, bucket); }
  bucket.count += 1;
  return bucket.count > max ? Math.ceil((bucket.resetAt - now) / 1000) : 0;
}

function refuse(res, seconds) {
  res.set('Retry-After', String(seconds));
  res.status(429).json({ error: `Too many requests. Please try again in ${seconds < 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}.`, code: 'rate_limited' });
}

/** Which special limit (besides the general one) a request falls under. */
function specificLimit(method, path) {
  if (method !== 'POST' && !(method === 'PUT' && path === '/me/pin')) return null;
  if (/^\/auth\/(login|signup|reset|reset\/complete|oidc\/start|delete-account|password)$/.test(path)) return 'signin';
  if (/^\/auth\/(invite|invite\/accept|invite\/join|household-link|household)$/.test(path)) return 'invite';
  if (/^\/auth\/(pair|pair\/accept)$/.test(path) || path === '/session/switch' || path === '/me/pin') return 'pairing';
  if (/^\/household\/import(\/|$)/.test(path)) return 'import';
  if (/^\/chores\/\d+\/share$/.test(path)) return 'share';
  return null;
}

/** For /api: the general limit plus the one for what is being asked. */
function apiLimits(req, res, next) {
  if (!enabled()) return next();
  const address = addressOf(req);
  const name = specificLimit(req.method, req.path);
  const wait = Math.max(hit('general', address), name ? hit(name, address) : 0);
  if (wait) return refuse(res, wait);
  next();
}

/** For /share: crawlers and strangers open these without signing in. */
function shareLimits(req, res, next) {
  if (!enabled()) return next();
  const wait = hit('publicShare', addressOf(req));
  if (wait) return refuse(res, wait);
  next();
}

/** Express' `trust proxy` setting from TRUST_PROXY: a number of hops, true/false, or a list of addresses. */
function trustProxySetting() {
  const v = (process.env.TRUST_PROXY || '').trim();
  if (!v || /^(false|no|off|0)$/i.test(v)) return false;
  if (/^(true|yes|on)$/i.test(v)) return true;
  return /^\d+$/.test(v) ? Number(v) : v;
}

module.exports = { apiLimits, shareLimits, trustProxySetting, hit, addressOf, LIMITS };
