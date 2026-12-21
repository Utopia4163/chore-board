/**
 * kidmode.js — profiles without accounts, paired devices, PINs and kid mode.
 *
 * A kid's own device is paired by a parent (a single-use link or QR code); a
 * shared device stays signed in as a parent and is switched into kid mode,
 * which only the parent's PIN ends. In kid mode the server treats every
 * request as the kid's, so a kid has a kid's permissions and nothing more.
 */

'use strict';

const QRCode = require('qrcode');
const { APP_URL } = require('./config');
const { query, transaction } = require('./db');
const { hashPassword, verifyPassword } = require('./password');
const { newToken, hashToken } = require('./tokens');
const { startDeviceSession, setActing } = require('./sessions');
const { Refused, claimAttempt, clearAttempts } = require('./accounts');

const PAIR_MS = 15 * 60_000;
const PIN_RE = /^\d{4,8}$/;

const validPin = (pin) => typeof pin === 'string' && PIN_RE.test(pin);
const badPin = () => new Refused(400, 'A PIN is 4 to 8 digits');

// ─── Paired devices ──────────────────────────────────────────────────────────

async function memberIn(householdId, memberId) {
  return (await query(
    `SELECT m.id, m.name, m.role, m.user_id, (p.member_id IS NOT NULL) AS has_pin
       FROM memberships m LEFT JOIN member_pins p ON p.member_id = m.id
      WHERE m.household_id = $1 AND m.id = $2 AND m.removed_at IS NULL`, [householdId, memberId])).rows[0];
}

async function createPairing(householdId, actor, memberId) {
  const target = await memberIn(householdId, memberId);
  if (!target) throw new Refused(404, 'No such member');
  if (target.role !== 'kid') throw new Refused(400, 'Only kids get paired devices. Parents sign in.');
  const token = newToken();
  const expiresAt = Date.now() + PAIR_MS;
  await query('DELETE FROM pairings WHERE expires_at < $1', [Date.now()]);
  await query('INSERT INTO pairings (token_hash, household_id, member_id, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [hashToken(token), householdId, memberId, actor.id, expiresAt]);
  const url = `${APP_URL}/#pair=${token}`;
  return { url, qr: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }), expiresAt };
}

/** The member a pairing link is for, if it is still good and its sender could still send it. */
async function findPairing(client, token, remove = false) {
  const { rows } = await client.query(
    `SELECT p.member_id FROM pairings p
      WHERE p.token_hash = $1 AND p.expires_at > $2
        AND EXISTS (SELECT 1 FROM memberships c WHERE c.id = p.created_by AND c.role = 'parent')
        AND EXISTS (SELECT 1 FROM memberships t WHERE t.id = p.member_id AND t.role = 'kid')
      ${remove ? 'FOR UPDATE OF p' : ''}`,
    [hashToken(token), Date.now()]);
  if (!rows[0]) throw new Refused(404, 'This pairing link has expired or was already used');
  if (remove) await client.query('DELETE FROM pairings WHERE token_hash = $1', [hashToken(token)]);
  return rows[0].member_id;
}

async function describePairing(token) {
  const memberId = await findPairing({ query }, token);
  const { rows } = await query(
    'SELECT m.name, h.name AS household FROM memberships m JOIN households h ON h.id = m.household_id WHERE m.id = $1', [memberId]);
  return { name: rows[0].name, household: rows[0].household };
}

async function pairDevice(req, res, { token, label } = {}) {
  const memberId = await transaction((client) => findPairing(client, token, true));
  const name = typeof label === 'string' ? label.trim().slice(0, 40) : '';
  await startDeviceSession(req, res, memberId, name || 'Paired device');
}

async function listDevices(householdId) {
  const { rows } = await query(
    `SELECT s.token_hash AS id, s.label, s.created_at, s.last_seen_at, m.id AS member_id, m.name AS member_name, m.avatar AS member_avatar
       FROM sessions s JOIN memberships m ON m.id = s.member_id
      WHERE m.household_id = $1 ORDER BY s.created_at DESC`, [householdId]);
  return rows;
}

async function removeDevice(householdId, id) {
  const { rowCount } = await query(
    `DELETE FROM sessions s USING memberships m
      WHERE s.token_hash = $2 AND m.id = s.member_id AND m.household_id = $1`, [householdId, String(id)]);
  if (!rowCount) throw new Refused(404, 'No such device');
}

// ─── PINs ────────────────────────────────────────────────────────────────────

async function setPin(householdId, memberId, pin) {
  if (!validPin(pin)) throw badPin();
  const hash = await hashPassword(pin);
  await query(
    `INSERT INTO member_pins (member_id, household_id, pin_hash) VALUES ($1, $2, $3)
     ON CONFLICT (member_id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash`, [memberId, householdId, hash]);
}

const clearPin = (householdId, memberId) =>
  query('DELETE FROM member_pins WHERE household_id = $1 AND member_id = $2', [householdId, memberId]);

/** Check a PIN. Guesses are counted per session: a kid mashing digits only delays themselves. */
async function checkPin(session, memberId, pin) {
  const key = `pin:${session.hash}`;
  await claimAttempt(key);
  const row = (await query('SELECT pin_hash FROM member_pins WHERE member_id = $1', [memberId])).rows[0];
  if (!validPin(pin) || !await verifyPassword(pin, row?.pin_hash)) throw new Refused(403, 'Wrong PIN');
  await clearAttempts(key);
}

// ─── Kid mode ────────────────────────────────────────────────────────────────

/** A signed-in parent (not already in kid mode) switches this device to a kid. */
async function switchTo(session, actor, kidId, pin) {
  if (session.kind !== 'user' || session.actingId || actor.role !== 'parent') {
    throw new Refused(403, 'Only a parent who is signed in can switch to a kid');
  }
  const kid = await memberIn(actor.household_id, kidId);
  if (!kid || kid.role !== 'kid') throw new Refused(404, 'No such kid');
  const mine = await memberIn(actor.household_id, actor.id);
  if (!mine.has_pin) {
    throw new Refused(409, 'Set a parent PIN first, so only you can switch back', { code: 'pin_needed' });
  }
  if (kid.has_pin) {
    if (pin === undefined || pin === '') throw new Refused(403, `Enter ${kid.name}’s PIN`, { code: 'kid_pin' });
    await checkPin(session, kid.id, pin);
  }
  await setActing(session.hash, kid.id);
}

/** Leave kid mode with the parent's PIN. */
async function switchBack(session, actorId, pin) {
  if (!session.actingId) throw new Refused(409, 'Not in kid mode');
  await checkPin(session, actorId, pin);
  await setActing(session.hash, null);
}

module.exports = {
  createPairing, describePairing, pairDevice, listDevices, removeDevice,
  setPin, clearPin, switchTo, switchBack,
};
