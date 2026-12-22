/**
 * accounts.js — local accounts, household creation, invite and password-reset
 * links. These run across households, as the connecting role, so every query on
 * household data here names its household.
 */

'use strict';

const { APP_URL, householdCreation, operatorEmails, PRIVATE_ADDRESS, localSignIn, mediaSettings } = require('./config');
const { query, transaction, inHousehold, lockHousehold, createHousehold, createAccountMember, lockHouseholdCreation } = require('./db');
const { unlinkMedia, dropHouseholdMedia } = require('./media');
const { hashPassword, verifyPassword, validPassword, MIN_LENGTH } = require('./password');
const { newToken, hashToken } = require('./tokens');
const privacy = require('./privacy');
const { cleanCurrency, cleanTimeZone } = require('./household');

const INVITE_MS = 7 * 86400_000;
const RESET_MS = 86400_000;
const FREE_FAILURES = 4;          // then each failure doubles the wait…
const FIRST_DELAY_MS = 30_000;
const MAX_DELAY_MS = 15 * 60_000; // …up to this
const FORGET_MS = 86400_000;

/** An error whose message is meant for the person making the request. */
class Refused extends Error {
  constructor(status, message, extra) {
    super(message);
    this.refused = true;
    this.status = status;
    Object.assign(this, extra);
  }
}

// ─── Input ───────────────────────────────────────────────────────────────────

const cleanEmail = (value) => {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : null;
};
const cleanName = (value) => (typeof value === 'string' ? value.trim().slice(0, 60) : '');

/** Validate the fields that make a new account, and hash the password. */
async function newAccount({ name, email, password } = {}) {
  const account = { name: cleanName(name), email: cleanEmail(email) };
  if (!account.name) throw new Refused(400, 'Your name is required');
  if (!account.email) throw new Refused(400, 'Enter an email address to sign in with');
  if (!validPassword(password)) throw new Refused(400, `Use a password of at least ${MIN_LENGTH} characters`);
  account.passwordHash = await hashPassword(password);
  return account;
}

/** Password features, when the instance has turned them off. */
function needLocal() {
  if (!localSignIn()) throw new Refused(403, 'Signing in with a password is turned off here');
}

async function assertEmailFree(client, email) {
  const { rows } = await client.query('SELECT 1 FROM users WHERE email = $1', [email]);
  if (rows[0]) throw new Refused(409, 'That email already has an account. Sign in instead.');
}

// ─── Creating a household ────────────────────────────────────────────────────

/** How an account signs in, for the rules below: single sign-on or password. */
async function methodOf(userId) {
  const { rows } = await query('SELECT 1 FROM identities WHERE user_id = $1 LIMIT 1', [userId]);
  return rows[0] ? 'oidc' : 'local';
}

/**
 * Whether a new household may be made. The first one always may. After that
 * the instance must be open, and a password account additionally needs a
 * private address: open sign-up on a public address is for single sign-on only.
 */
async function canCreateHousehold(method = 'local', client = { query }, link = null, email = null) {
  const { maxHouseholds } = mediaSettings();
  const count = Number((await client.query('SELECT COUNT(*) AS n FROM households')).rows[0].n);
  if (maxHouseholds && count >= maxHouseholds) return false;
  if (count === 0) return true; // the first household is always allowed
  // In invite mode a single-use link from the operator is the permission, for either sign-in method.
  if (householdCreation() === 'invite') return Boolean(link) && await linkUsable(client, link, email);
  return householdCreation() === 'open' && (method === 'oidc' || PRIVATE_ADDRESS);
}

/** When a privacy page is set, creating or joining a household means accepting it. */
function needPrivacy(body) {
  const page = privacy.current();
  if (page && !privacy.truthy(body.acceptPrivacy)) {
    throw Object.assign(new Refused(400, 'Please read and accept the privacy and terms to continue'), { code: 'privacy' });
  }
  return page;
}

const LINK_MS = 7 * 86400_000;
// A link made for an e-mail address works for that address only. With no address
// given (opening the link), only the token is checked.
const liveLink = async (client, tokenHash) => (await client.query(
  'SELECT email FROM household_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2',
  [tokenHash, Date.now()])).rows[0];
const forEmail = (link, email) => !link.email || !email || link.email === String(email).trim().toLowerCase();
const linkUsable = async (client, token, email = null) => {
  const link = await liveLink(client, hashToken(String(token)));
  return Boolean(link) && forEmail(link, email);
};

/** Use up a household link inside the creating transaction (it rolls back with it). */
async function claimLink(client, token) {
  const { rows } = await client.query(
    `UPDATE household_links SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING id`,
    [hashToken(String(token)), Date.now()]);
  return rows[0]?.id ?? null;
}
const noteLinkUse = (client, linkId, householdId) =>
  linkId && client.query('UPDATE household_links SET used_household_id = $2 WHERE id = $1', [linkId, householdId]);

/** What a person is told when a household may not be made. */
const noNewHouseholds = () => householdCreation() === 'invite'
  ? 'A household link from the person who runs this server is needed to create a household, and this one is missing, used up, expired or for a different email address.'
  : NO_NEW_HOUSEHOLDS;

/** Describe a household link for the page it opens (nothing secret). */
async function describeLink(token) {
  const link = await liveLink({ query }, hashToken(String(token)));
  if (!link) throw new Refused(404, 'This household link has expired or was already used.');
  return { ok: true, email: link.email };
}

/** The link being used for this creation, if one is needed (not for the very first household). */
async function usesLink(client, link) {
  if (householdCreation() !== 'invite' || !link) return null;
  if ((await client.query('SELECT COUNT(*) AS n FROM households')).rows[0].n < 1) return null;
  const id = await claimLink(client, link);
  if (!id) throw new Refused(403, noNewHouseholds());
  return id;
}

const NO_NEW_HOUSEHOLDS = 'New households cannot be created here. Ask for an invite link.';

function householdFields(body) {
  const currency = body.currency === undefined ? '$' : cleanCurrency(body.currency);
  if (!currency) throw new Refused(400, 'Currency must be 1 to 5 characters, such as $ or CHF');
  return { name: cleanName(body.householdName) || 'My household', currency, timeZone: cleanTimeZone(body.timeZone) };
}

async function signUp(body = {}) {
  needLocal();
  const link = body.householdLink || null;
  const email = String(body.email || '');
  if (!await canCreateHousehold('local', { query }, link, email)) throw new Refused(403, noNewHouseholds());
  const page = needPrivacy(body);
  const account = await newAccount(body);
  const fields = householdFields(body);

  return transaction(async (client) => {
    await lockHouseholdCreation(client);
    if (!await canCreateHousehold('local', client, link, email)) throw new Refused(403, noNewHouseholds());
    await assertEmailFree(client, account.email);
    const linkId = await usesLink(client, link);
    const made = await createHousehold(client, {
      ...fields, ownerEmail: account.email, ownerName: account.name, passwordHash: account.passwordHash,
    });
    await noteLinkUse(client, linkId, made.householdId);
    if (page) await privacy.record(client, made.userId, page.version);
    return made.userId;
  });
}

/** A signed-in account with no household makes one. */
async function createHouseholdFor(userId, body = {}) {
  const name = cleanName(body.name);
  if (!name) throw new Refused(400, 'Your name is required');
  const fields = householdFields(body);
  await assertNoHousehold({ query }, userId);
  const method = await methodOf(userId);
  const link = body.householdLink || null;
  const email = (await query('SELECT email FROM users WHERE id = $1', [userId])).rows[0]?.email;
  if (!await canCreateHousehold(method, { query }, link, email)) throw new Refused(403, noNewHouseholds());
  const page = needPrivacy(body);
  await transaction(async (client) => {
    await lockHouseholdCreation(client);
    await assertNoHousehold(client, userId);
    if (!await canCreateHousehold(method, client, link, email)) throw new Refused(403, noNewHouseholds());
    const linkId = await usesLink(client, link);
    const made = await createHousehold(client, { ...fields, userId, ownerName: name });
    await noteLinkUse(client, linkId, made.householdId);
    if (page) await privacy.record(client, userId, page.version);
  });
}

async function assertNoHousehold(client, userId) {
  const { rows } = await client.query('SELECT 1 FROM memberships WHERE user_id = $1', [userId]);
  if (rows[0]) throw new Refused(409, 'You already belong to a household');
}

/**
 * In invite mode, whether single sign-on may make a new account for this
 * address: an operator, or someone holding a live household link (for them) or
 * a parent's invite. The very first household needs neither.
 */
async function mayMakeAccount(client, email, permitHash) {
  if (householdCreation() !== 'invite' || operatorEmails().includes(email)) return true;
  if ((await client.query('SELECT COUNT(*) AS n FROM households')).rows[0].n < 1) return true;
  if (!permitHash) return false;
  const link = await liveLink(client, permitHash);
  if (link) return forEmail(link, email);
  return Boolean((await client.query('SELECT 1 FROM invites WHERE token_hash = $1 AND expires_at > $2',
    [permitHash, Date.now()])).rows[0]);
}

// ─── Signing in ──────────────────────────────────────────────────────────────

/**
 * Count an attempt before checking it, in one statement, so that parallel
 * guesses cannot all slip in ahead of the delay. Success clears the count.
 */
async function claimAttempt(key) {
  const now = Date.now();
  await query('DELETE FROM login_attempts WHERE last_at < $1', [now - FORGET_MS]);
  const { rows } = await query(
    `INSERT INTO login_attempts AS a (key, failures, next_at, last_at) VALUES ($1, 1, 0, $2)
     ON CONFLICT (key) DO UPDATE SET
       failures = a.failures + 1,
       next_at = CASE WHEN a.failures + 1 > $3
                      THEN $2 + LEAST($4 * power(2, LEAST(a.failures - $3, 20)), $5)::bigint ELSE 0 END,
       last_at = $2
     WHERE a.next_at <= $2
     RETURNING failures`,
    [key, now, FREE_FAILURES, FIRST_DELAY_MS, MAX_DELAY_MS]);
  if (rows[0]) return;
  const held = (await query('SELECT next_at FROM login_attempts WHERE key = $1', [key])).rows[0];
  const seconds = Math.max(1, Math.ceil(((held?.next_at || now) - now) / 1000));
  throw new Refused(429, `Too many tries. Wait ${seconds > 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`} and try again.`,
    { retryAfter: seconds });
}

const clearAttempts = (key) => query('DELETE FROM login_attempts WHERE key = $1', [key]);

async function signIn({ email, password } = {}) {
  needLocal();
  const address = cleanEmail(email);
  if (!address) throw new Refused(401, 'Wrong email or password');
  await claimAttempt(address);
  const user = (await query('SELECT id, password_hash FROM users WHERE email = $1', [address])).rows[0];
  if (!await verifyPassword(password, user?.password_hash)) throw new Refused(401, 'Wrong email or password');
  await clearAttempts(address);
  return user.id;
}

// ─── Invite links ────────────────────────────────────────────────────────────

// Parents invite kids; only the owner adds parents.
const mayInvite = (actor, role) => actor.role === 'parent' && (role === 'kid' || actor.is_owner);

async function createInvite(householdId, actor, role) {
  if (!['parent', 'kid'].includes(role)) throw new Refused(400, 'role must be parent or kid');
  if (!mayInvite(actor, role)) throw new Refused(403, 'Only the household owner can invite a parent');
  const token = newToken();
  const expiresAt = Date.now() + INVITE_MS;
  await query('DELETE FROM invites WHERE expires_at < $1', [Date.now()]);
  await query('INSERT INTO invites (token_hash, household_id, role, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [hashToken(token), householdId, role, actor.id, expiresAt]);
  return { url: `${APP_URL}/#invite=${token}`, role, expiresAt };
}

/** An invite for a profile that exists but has no account: the new account is attached to its history. */
async function createProfileInvite(householdId, actor, memberId) {
  const target = (await query('SELECT id, role, user_id FROM memberships WHERE household_id = $1 AND id = $2 AND removed_at IS NULL',
    [householdId, memberId])).rows[0];
  if (!target) throw new Refused(404, 'No such member');
  if (target.user_id) throw new Refused(409, 'This person already has an account');
  if (!mayInvite(actor, target.role)) throw new Refused(403, 'Only the household owner can invite a parent');
  const token = newToken();
  const expiresAt = Date.now() + INVITE_MS;
  await query('DELETE FROM invites WHERE expires_at < $1 OR member_id = $2', [Date.now(), memberId]);
  await query('INSERT INTO invites (token_hash, household_id, role, created_by, member_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [hashToken(token), householdId, target.role, actor.id, memberId, expiresAt]);
  return { url: `${APP_URL}/#invite=${token}`, role: target.role, expiresAt };
}

/** The invite behind a token, if it is still good and its sender could still send it. */
async function findInvite(client, token, lock = '') {
  const { rows } = await client.query(
    `SELECT i.household_id, i.role, i.member_id, h.name AS household_name, pm.name AS profile_name,
            m.role AS actor_role, m.is_owner
       FROM invites i
       JOIN households h ON h.id = i.household_id
       JOIN memberships m ON m.id = i.created_by
       LEFT JOIN memberships pm ON pm.id = i.member_id
      WHERE i.token_hash = $1 AND i.expires_at > $2 AND (i.member_id IS NULL OR pm.user_id IS NULL) ${lock}`,
    [hashToken(token), Date.now()]);
  const invite = rows[0];
  if (!invite || !mayInvite({ role: invite.actor_role, is_owner: invite.is_owner }, invite.role)) {
    throw new Refused(404, 'This invite link has expired or was already used');
  }
  return invite;
}

async function describeInvite(token) {
  const invite = await findInvite({ query }, token);
  return { household: invite.household_name, role: invite.role, profile: invite.profile_name };
}

/** Make the account a member: a new member, or the profile the invite names. Returns the user id. */
async function joinHousehold(client, invite, { userId = null, name, email, passwordHash }) {
  if (!invite.member_id) {
    return (await createAccountMember(client, { householdId: invite.household_id, userId, name, email, passwordHash, role: invite.role })).user_id;
  }
  const id = userId || (await client.query('INSERT INTO users (email, password_hash, created_at) VALUES ($1, $2, $3) RETURNING id',
    [email, passwordHash, Date.now()])).rows[0].id;
  const attached = await client.query('UPDATE memberships SET user_id = $2 WHERE id = $1 AND user_id IS NULL', [invite.member_id, id]);
  if (!attached.rowCount) throw new Refused(404, 'This invite link has expired or was already used');
  return id;
}

async function acceptInvite(body = {}) {
  needLocal();
  const first = await findInvite({ query }, body.token); // do not hash passwords for dead links
  const page = needPrivacy(body);
  const account = await newAccount({ ...body, name: first.profile_name || body.name });
  return transaction(async (client) => {
    const invite = await findInvite(client, body.token, 'FOR UPDATE OF i');
    await assertEmailFree(client, account.email);
    const userId = await joinHousehold(client, invite, account);
    await client.query('DELETE FROM invites WHERE token_hash = $1', [hashToken(body.token)]);
    if (page) await privacy.record(client, userId, page.version);
    return userId;
  });
}

/** A signed-in account with no household joins through an invite link. */
async function joinWithInvite(userId, { token, name, acceptPrivacy } = {}) {
  const first = await findInvite({ query }, token);
  const page = needPrivacy({ acceptPrivacy });
  const memberName = cleanName(first.profile_name || name);
  if (!memberName) throw new Refused(400, 'Your name is required');
  await transaction(async (client) => {
    const invite = await findInvite(client, token, 'FOR UPDATE OF i');
    await assertNoHousehold(client, userId);
    await joinHousehold(client, invite, { userId, name: memberName });
    await client.query('DELETE FROM invites WHERE token_hash = $1', [hashToken(token)]);
    if (page) await privacy.record(client, userId, page.version);
  });
}

/** Give a signed-in single-sign-on account a password too. */
async function addPassword(userId, { password } = {}) {
  needLocal();
  if (!validPassword(password)) throw new Refused(400, `Use a password of at least ${MIN_LENGTH} characters`);
  const passwordHash = await hashPassword(password);
  const { rowCount } = await query('UPDATE users SET password_hash = $2 WHERE id = $1 AND password_hash IS NULL', [userId, passwordHash]);
  if (!rowCount) throw new Refused(409, 'This account already has a password');
}

// ─── Password reset links ────────────────────────────────────────────────────

/**
 * Who may reset whom: parents reset kids, the owner resets other parents, and
 * the owner can only be reset by the server command.
 */
function mayReset(actor, target) {
  if (actor.id === target.id || target.is_owner || actor.role !== 'parent') return false;
  return target.role === 'kid' || actor.is_owner;
}

async function issueReset(userId, createdBy) {
  const token = newToken();
  const expiresAt = Date.now() + RESET_MS;
  await query('DELETE FROM password_resets WHERE user_id = $1 OR expires_at < $2', [userId, Date.now()]);
  await query('INSERT INTO password_resets (token_hash, user_id, created_by, expires_at) VALUES ($1, $2, $3, $4)',
    [hashToken(token), userId, createdBy, expiresAt]);
  return { url: `${APP_URL}/#reset=${token}`, expiresAt };
}

async function createReset(householdId, actor, memberId) {
  needLocal();
  const { rows } = await query(
    `SELECT m.id, m.user_id, m.role, m.is_owner, u.has_password
       FROM memberships m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.household_id = $1 AND m.id = $2 AND m.removed_at IS NULL`,
    [householdId, memberId]);
  const target = rows[0];
  if (!target) throw new Refused(404, 'No such member');
  if (!mayReset(actor, target)) throw new Refused(403, 'You cannot reset this password');
  if (!target.has_password) throw new Refused(400, 'This person does not sign in with a password');
  return issueReset(target.user_id, actor.id);
}

/** For the server command: a reset link for a household owner. */
async function createOwnerReset(email) {
  needLocal();
  const { rows } = await query(
    `SELECT u.id, u.email FROM users u JOIN memberships m ON m.user_id = u.id
      WHERE m.is_owner AND u.has_password AND ($1::text IS NULL OR u.email = $1) ORDER BY u.email`,
    [email ? String(email).trim().toLowerCase() : null]);
  if (rows.length !== 1) return { owners: rows.map((r) => r.email) };
  return { email: rows[0].email, ...await issueReset(rows[0].id, null) };
}

async function findReset(client, token, lock = '') {
  const { rows } = await client.query(
    `SELECT r.user_id, r.created_by, u.email FROM password_resets r JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = $1 AND r.expires_at > $2 ${lock}`,
    [hashToken(token), Date.now()]);
  const reset = rows[0];
  let allowed = Boolean(reset);
  if (reset?.created_by) {
    const pair = (await client.query(
      `SELECT a.id, a.role, a.is_owner, t.id AS target_id, t.role AS target_role, t.is_owner AS target_owner
         FROM memberships a JOIN memberships t ON t.household_id = a.household_id
        WHERE a.id = $1 AND t.user_id = $2`,
      [reset.created_by, reset.user_id])).rows[0];
    allowed = Boolean(pair) && mayReset(pair, { id: pair.target_id, role: pair.target_role, is_owner: pair.target_owner });
  }
  if (!allowed) throw new Refused(404, 'This reset link has expired or was already used');
  return reset;
}

const describeReset = async (token) => {
  needLocal();
  return { email: (await findReset({ query }, token)).email };
};

async function resetPassword({ token, password } = {}) {
  needLocal();
  await findReset({ query }, token);
  if (!validPassword(password)) throw new Refused(400, `Use a password of at least ${MIN_LENGTH} characters`);
  const passwordHash = await hashPassword(password);
  return transaction(async (client) => {
    const reset = await findReset(client, token, 'FOR UPDATE OF r');
    await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [reset.user_id, passwordHash]);
    await client.query('DELETE FROM password_resets WHERE user_id = $1', [reset.user_id]);
    await client.query('DELETE FROM sessions WHERE user_id = $1', [reset.user_id]);
    await client.query('DELETE FROM login_attempts WHERE key = $1', [reset.email]);
    return reset.user_id;
  });
}

// ─── Leaving ─────────────────────────────────────────────────────────────────

/** Ask for the password again before something that cannot be undone (a session alone is not enough for a password account). */
async function reauth(userId, password) {
  const user = (await query('SELECT has_password, password_hash FROM users WHERE id = $1', [userId])).rows[0];
  if (!user?.has_password) return;
  const key = `reauth:${userId}`;
  await claimAttempt(key);
  // 403, not 401: the app treats 401 as "your session ended".
  if (!await verifyPassword(password, user.password_hash)) throw new Refused(403, 'Wrong password');
  await clearAttempts(key);
}

/** Everything that let a removed member (or their devices) in or act for the household. */
async function removeMemberAccess(householdId, memberId) {
  await query('DELETE FROM sessions WHERE member_id = $1', [memberId]);
  await query('UPDATE sessions SET acting_member_id = NULL WHERE acting_member_id = $1', [memberId]);
  await query('DELETE FROM member_pins WHERE household_id = $1 AND member_id = $2', [householdId, memberId]);
  await query('DELETE FROM invites WHERE household_id = $1 AND (member_id = $2 OR created_by = $2)', [householdId, memberId]);
  await query('DELETE FROM pairings WHERE household_id = $1 AND (member_id = $2 OR created_by = $2)', [householdId, memberId]);
  await query('DELETE FROM password_resets WHERE created_by = $1', [memberId]);
}

/** Take someone out of the household, keeping the household's records. */
async function removeMember(householdId, actorId, memberId, { former = false } = {}) {
  const files = await inHousehold(householdId, { lock: true }, (db) => db.removeMember(memberId, { former, decidedBy: actorId }));
  await removeMemberAccess(householdId, memberId);
  files.forEach((f) => unlinkMedia(householdId, f));
}

/**
 * Erase a person's account. Their name leaves the household's records
 * ("Former member"); the records stay. An owner has to hand over or delete first.
 */
async function deleteAccount(userId, { password } = {}) {
  await reauth(userId, password);
  const own = (await query('SELECT id, household_id, is_owner FROM memberships WHERE user_id = $1', [userId])).rows[0];
  if (own?.is_owner) throw new Refused(409, 'You own this household. Transfer ownership or delete the household first.');
  if (own) await removeMember(own.household_id, own.id, own.id, { former: true });
  await query('DELETE FROM users WHERE id = $1', [userId]);
}

/** Delete a household, every record in it and its uploaded files. */
async function deleteHousehold(householdId, userId, { password, confirm } = {}) {
  await reauth(userId, password);
  await eraseHousehold(householdId, confirm);
}

/** Delete a household once its name has been typed. Used by the owner and by the operator. */
async function eraseHousehold(householdId, confirm) {
  const files = await transaction(async (client) => {
    await lockHousehold(client, householdId);
    const household = (await client.query('SELECT name FROM households WHERE id = $1', [householdId])).rows[0];
    if (!household || String(confirm ?? '').trim() !== household.name.trim()) {
      throw new Refused(400, 'Type the household name exactly to confirm');
    }
    const media = (await client.query('SELECT filename FROM chore_media WHERE household_id = $1', [householdId])).rows;
    await client.query('DELETE FROM households WHERE id = $1', [householdId]);
    return media.map((m) => m.filename);
  });
  await dropHouseholdMedia(householdId, files);
}

module.exports = { mayMakeAccount,
  reauth, eraseHousehold, removeMemberAccess, removeMember, deleteAccount, deleteHousehold,
  Refused, claimAttempt, clearAttempts, canCreateHousehold, describeLink, LINK_MS, methodOf, signUp, signIn, createHouseholdFor, addPassword,
  createInvite, createProfileInvite, describeInvite, acceptInvite, joinWithInvite,
  createReset, createOwnerReset, describeReset, resetPassword,
};
