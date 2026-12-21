/**
 * db — connection pool, migrations and transactions.
 *
 * Household data is only reachable through inHousehold(), which runs as the
 * chore_app role with app.household_id set, so row-level security applies.
 * The few cross-household lookups (who is this, whose share link is this) live
 * here and run as the connecting role.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
const { createStore } = require('./store');

// int8 (timestamps, COUNT, SUM) as numbers: all values here are far below 2^53.
types.setTypeParser(20, Number);

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');
const LOCK_MIGRATE = 1;   // advisory lock namespaces
const LOCK_HOUSEHOLD = 2;
const LOCK_BOOTSTRAP = 3;

let pool = null;

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    // An idle connection dropped by the server (e.g. a sleeping database) must
    // not crash the process; the pool opens a new one on the next query.
    pool.on('error', (err) => console.warn('[db] idle connection lost:', err.message));
  }
  return pool;
}

async function close() {
  const p = pool;
  pool = null;
  if (p) await p.end();
}

async function transaction(fn) {
  const client = await getPool().connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Apply any numbered SQL files not yet recorded in schema_migrations. */
async function migrate() {
  return transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1, 0)', [LOCK_MIGRATE]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const applied = [];
    for (const name of fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()) {
      if (done.has(name)) continue;
      await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      applied.push(name);
    }
    return applied;
  });
}

const lockHousehold = (client, householdId) =>
  client.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_HOUSEHOLD, householdId]);

/**
 * Run fn(store) in one transaction limited to one household. With `lock`,
 * requests that change the same household run one at a time, so
 * check-then-write sequences (approve, redeem, pay out) cannot interleave.
 */
async function inHousehold(householdId, { lock = false } = {}, fn) {
  return transaction(async (client) => {
    if (lock) await client.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_HOUSEHOLD, householdId]);
    await client.query('SET LOCAL ROLE chore_app');
    await client.query("SELECT set_config('app.household_id', $1, true)", [String(householdId)]);
    return fn(createStore(client, householdId), client);
  });
}

// ─── Cross-household lookups ─────────────────────────────────────────────────

/** A query as the connecting role: accounts and lookups across households. */
const query = (text, params) => getPool().query(text, params);

async function findMembershipByUser(userId) {
  const { rows } = await query('SELECT id, household_id FROM memberships WHERE user_id = $1', [userId]);
  return rows[0];
}

/** Serialise household creation, so "only the first" stays true. */
const lockHouseholdCreation = (client) => client.query('SELECT pg_advisory_xact_lock($1, 0)', [LOCK_BOOTSTRAP]);

/** Create a household with its owner. Settings must already be validated. */
async function createHousehold(client, { name, ownerEmail, ownerName, passwordHash = null, userId = null, currency = '$', timeZone = null }) {
  const household = (await client.query(
    'INSERT INTO households (name, currency, time_zone, created_at) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, currency, timeZone, Date.now()])).rows[0];
  const member = await createAccountMember(client, {
    householdId: household.id, userId, email: ownerEmail, name: ownerName, passwordHash, role: 'parent', isOwner: true,
  });
  return { householdId: household.id, memberId: member.id, userId: member.user_id };
}

/** A member for an existing account, or for a new one made from email and password hash. */
async function createAccountMember(client, { householdId, userId = null, email, name, role, passwordHash = null, isOwner = false }) {
  const at = Date.now();
  const id = userId || (await client.query(
    'INSERT INTO users (email, password_hash, created_at) VALUES ($1, $2, $3) RETURNING id',
    [email, passwordHash, at])).rows[0].id;
  return (await client.query(
    `INSERT INTO memberships (household_id, user_id, name, role, is_owner, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, household_id, user_id`,
    [householdId, id, name, role, isOwner, at])).rows[0];
}

async function householdForShareToken(token) {
  // Only while the household has share links on and is not suspended: otherwise every link is a 404.
  const { rows } = await query(
    `SELECT c.household_id FROM chores c JOIN households h ON h.id = c.household_id
      WHERE c.share_token = $1 AND h.share_links AND h.suspended_at IS NULL`, [token]);
  return rows[0]?.household_id;
}

module.exports = {
  migrate, close, transaction, inHousehold, query, lockHousehold,
  findMembershipByUser, lockHouseholdCreation, createHousehold, createAccountMember, householdForShareToken,
};
