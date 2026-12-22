/**
 * operator.js — the person who runs this server: household links, a list of
 * households (names, counts and sizes only, never their contents), suspend, delete.
 */

'use strict';

const { operatorEmails, PRIVATE_ADDRESS } = require('./config');
const { query } = require('./db');
const { newToken, hashToken } = require('./tokens');
const { APP_URL } = require('./config');
const accounts = require('./accounts');
const { mailConfigured, sendMail } = require('./mail');

const { Refused, LINK_MS } = accounts;

/**
 * Whether this account is an operator: its e-mail is listed AND the address
 * can be trusted. Single sign-on e-mails are verified by the provider;
 * password sign-up e-mails are not, so those only count on a private address.
 */
async function isOperator(userId) {
  const listed = operatorEmails();
  if (!userId || !listed.length) return false;
  const user = (await query('SELECT email FROM users WHERE id = $1', [userId])).rows[0];
  if (!user || !listed.includes(user.email.toLowerCase())) return false;
  if (PRIVATE_ADDRESS) return true;
  return Boolean((await query('SELECT 1 FROM identities WHERE user_id = $1 LIMIT 1', [userId])).rows[0]);
}

async function listHouseholds() {
  const { rows } = await query(`
    SELECT h.id, h.name, h.created_at, h.suspended_at,
      (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.household_id = h.id AND m.is_owner AND m.removed_at IS NULL LIMIT 1) AS owner_email,
      (SELECT COUNT(*) FROM memberships m WHERE m.household_id = h.id AND m.removed_at IS NULL) AS members,
      (SELECT COALESCE(SUM(size), 0) FROM chore_media WHERE household_id = h.id) AS storage_bytes,
      GREATEST(h.created_at,
        COALESCE((SELECT MAX(GREATEST(created_at, COALESCE(done_at, 0), COALESCE(approved_at, 0), COALESCE(claimed_at, 0)))
                    FROM chores WHERE household_id = h.id), 0),
        COALESCE((SELECT MAX(created_at) FROM ledger WHERE household_id = h.id), 0)) AS last_activity
      FROM households h ORDER BY h.created_at DESC, h.id DESC`);
  return rows.map((r) => ({
    id: r.id, name: r.name, ownerEmail: r.owner_email, members: r.members, storageBytes: r.storage_bytes,
    createdAt: r.created_at, lastActivity: r.last_activity, suspended: Boolean(r.suspended_at),
  }));
}

const pendingLinks = async () => (await query(
  `SELECT id, note, email, created_at, expires_at FROM household_links
    WHERE used_at IS NULL AND expires_at > $1 ORDER BY created_at DESC`, [Date.now()])).rows
  .map((l) => ({ id: l.id, note: l.note, email: l.email, createdAt: l.created_at, expiresAt: l.expires_at }));

async function createLink(userId, note, email) {
  const address = String(email || '').trim().toLowerCase();
  if (address && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Refused(400, 'That is not an e-mail address');
  const token = newToken();
  const now = Date.now();
  await query('DELETE FROM household_links WHERE expires_at < $1 AND used_at IS NULL', [now - 30 * 86400_000]);
  await query('INSERT INTO household_links (token_hash, note, email, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [hashToken(token), String(note || '').trim().slice(0, 80) || null, address || null, userId, now, now + LINK_MS]);
  const url = `${APP_URL}/#household=${token}`;
  const made = { url, expiresAt: now + LINK_MS };
  if (!address || !mailConfigured()) return made;
  // The link is returned either way, so it can be sent by hand if this fails.
  return {
    ...made,
    emailed: await sendMail({
      to: address,
      subject: 'Your Chore Board invitation',
      text: `You have been invited to set up your family's Chore Board.\n\nOpen this link and use this email address (${address}):\n${url}\n\n`
        + 'The link works once and expires in 7 days. If you did not expect this, you can ignore it.\n',
    }),
  };
}

async function cancelLink(id) {
  const { rowCount } = await query('DELETE FROM household_links WHERE id = $1 AND used_at IS NULL', [Number(id) || 0]);
  if (!rowCount) throw new Refused(404, 'No such link, or it was already used');
}

async function setSuspended(householdId, suspended) {
  const { rowCount } = await query('UPDATE households SET suspended_at = $2 WHERE id = $1',
    [Number(householdId) || 0, suspended ? Date.now() : null]);
  if (!rowCount) throw new Refused(404, 'No such household');
  if (suspended) { // end everyone's sessions in it, so nothing keeps running on a stale page
    await query(`DELETE FROM sessions WHERE member_id IN (SELECT id FROM memberships WHERE household_id = $1)`, [householdId]);
  }
}

async function deleteHousehold(householdId, confirm) {
  const id = Number(householdId) || 0;
  if (!(await query('SELECT 1 FROM households WHERE id = $1', [id])).rows[0]) throw new Refused(404, 'No such household');
  await accounts.eraseHousehold(id, confirm);
}

module.exports = { isOperator, listHouseholds, pendingLinks, createLink, cancelLink, setSuspended, deleteHousehold };
