/**
 * sessions.js — sign-in sessions kept in the database, named by an opaque
 * cookie. Three kinds:
 *   - a person's own sign-in: ends after 30 idle days, on sign-out, or when
 *     the password is reset;
 *   - a paired device, which belongs to a profile and lasts until a parent
 *     removes it;
 *   - either can be in kid mode, acting as a kid until the parent's PIN.
 */

'use strict';

const { APP_URL } = require('./config');
const { query } = require('./db');
const { newToken, hashToken } = require('./tokens');

const IDLE_MS = 30 * 86400_000;
const DEVICE_MS = 400 * 86400_000; // the longest a browser keeps a cookie
const TOUCH_MS = 3600_000; // how often an active session is pushed forward

const SECURE = APP_URL.startsWith('https:');
const COOKIE = SECURE ? '__Host-cb_session' : 'cb_session';
const OPTIONS = { httpOnly: true, secure: SECURE, sameSite: 'lax', path: '/' };

function tokenFrom(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && value) return value;
  }
  return null;
}

const setCookie = (res, token, maxAge) => res.cookie(COOKIE, token, { ...OPTIONS, maxAge });

/** Replace whatever session this browser had with a new one, and set its cookie. */
async function begin(req, res, { userId = null, memberId = null, label = null }) {
  const old = tokenFrom(req);
  const token = newToken();
  const now = Date.now();
  await query('DELETE FROM sessions WHERE token_hash = $1 OR (member_id IS NULL AND last_seen_at < $2)',
    [old ? hashToken(old) : '', now - IDLE_MS]);
  await query(
    'INSERT INTO sessions (token_hash, user_id, member_id, label, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $5)',
    [hashToken(token), userId, memberId, label, now]);
  setCookie(res, token, memberId ? DEVICE_MS : IDLE_MS);
}

/** Sign `userId` in on this browser. */
const startSession = (req, res, userId) => begin(req, res, { userId });

/** Set this browser up as a paired device for a profile. */
const startDeviceSession = (req, res, memberId, label) => begin(req, res, { memberId, label });

/**
 * The current session: { hash, kind: 'user'|'device', userId, memberId, actingId }, or null.
 */
async function sessionInfo(req, res) {
  const token = tokenFrom(req);
  if (!token) return null;
  const now = Date.now();
  const hash = hashToken(token);
  const { rows } = await query(
    `SELECT user_id, member_id, acting_member_id, last_seen_at FROM sessions
      WHERE token_hash = $1 AND (member_id IS NOT NULL OR last_seen_at >= $2)`,
    [hash, now - IDLE_MS]);
  const row = rows[0];
  if (!row) return null;
  if (now - row.last_seen_at > TOUCH_MS) {
    await query('UPDATE sessions SET last_seen_at = $2 WHERE token_hash = $1', [hash, now]);
    setCookie(res, token, row.member_id ? DEVICE_MS : IDLE_MS);
  }
  return {
    hash, kind: row.member_id ? 'device' : 'user',
    userId: row.user_id, memberId: row.member_id, actingId: row.acting_member_id,
  };
}

/** The signed-in account's id, or null (also null for a paired device). */
async function sessionUser(req, res) {
  return (await sessionInfo(req, res))?.userId ?? null;
}

const setActing = (hash, memberId) =>
  query('UPDATE sessions SET acting_member_id = $2 WHERE token_hash = $1', [hash, memberId]);

async function endSession(req, res) {
  const token = tokenFrom(req);
  if (token) await query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  res.clearCookie(COOKIE, OPTIONS);
}

module.exports = { startSession, startDeviceSession, sessionInfo, sessionUser, setActing, endSession };
