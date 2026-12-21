/**
 * sessions.js — sign-in sessions kept in the database, named by an opaque
 * cookie. They end after 30 days without use, on sign-out, or when the
 * password is reset.
 */

'use strict';

const { APP_URL } = require('./config');
const { query } = require('./db');
const { newToken, hashToken } = require('./tokens');

const IDLE_MS = 30 * 86400_000;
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

const setCookie = (res, token) => res.cookie(COOKIE, token, { ...OPTIONS, maxAge: IDLE_MS });

/** Sign `userId` in on this browser, replacing any session it already had. */
async function startSession(req, res, userId) {
  const old = tokenFrom(req);
  const token = newToken();
  const now = Date.now();
  await query('DELETE FROM sessions WHERE token_hash = $1 OR last_seen_at < $2',
    [old ? hashToken(old) : '', now - IDLE_MS]);
  await query('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES ($1, $2, $3, $3)',
    [hashToken(token), userId, now]);
  setCookie(res, token);
}

/** The signed-in user's id, or null. */
async function sessionUser(req, res) {
  const token = tokenFrom(req);
  if (!token) return null;
  const now = Date.now();
  const { rows } = await query(
    'SELECT user_id, last_seen_at FROM sessions WHERE token_hash = $1 AND last_seen_at >= $2',
    [hashToken(token), now - IDLE_MS]);
  if (!rows[0]) return null;
  if (now - rows[0].last_seen_at > TOUCH_MS) {
    await query('UPDATE sessions SET last_seen_at = $2 WHERE token_hash = $1', [hashToken(token), now]);
    setCookie(res, token);
  }
  return rows[0].user_id;
}

async function endSession(req, res) {
  const token = tokenFrom(req);
  if (token) await query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
  res.clearCookie(COOKIE, OPTIONS);
}

module.exports = { startSession, sessionUser, endSession };
