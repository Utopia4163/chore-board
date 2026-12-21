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

async function findMembership(email) {
  const { rows } = await getPool().query(
    `SELECT m.id, m.household_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1`,
    [email]);
  return rows[0];
}

/** Create a household with its owner. Settings must already be validated. */
async function createHousehold(client, { name, ownerEmail, ownerName, currency = '$', timeZone = null }) {
  const at = Date.now();
  const household = (await client.query(
    'INSERT INTO households (name, currency, time_zone, created_at) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, currency, timeZone, at])).rows[0];
  const member = await createAccountMember(client, {
    householdId: household.id, email: ownerEmail, name: ownerName, role: 'parent', isOwner: true,
  });
  return { householdId: household.id, memberId: member.id };
}

async function createAccountMember(client, { householdId, email, name, role, isOwner = false }) {
  const at = Date.now();
  const user = (await client.query(
    'INSERT INTO users (email, created_at) VALUES ($1, $2) RETURNING id', [email, at])).rows[0];
  return (await client.query(
    `INSERT INTO memberships (household_id, user_id, name, role, is_owner, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, household_id`,
    [householdId, user.id, name, role, isOwner, at])).rows[0];
}

/**
 * TEMPORARY, for the temporary identity only: the first person creates the
 * household, anyone else joins it as a kid. Replaced by real sign-up.
 */
async function joinFirstHousehold(email, name) {
  return transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1, 0)', [LOCK_BOOTSTRAP]);
    const existing = (await client.query(
      'SELECT m.id, m.household_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1',
      [email])).rows[0];
    if (existing) return existing;
    const first = (await client.query('SELECT id FROM households ORDER BY id LIMIT 1')).rows[0];
    if (first) return createAccountMember(client, { householdId: first.id, email, name, role: 'kid' });
    const made = await createHousehold(client, { name: 'My household', ownerEmail: email, ownerName: name });
    return { id: made.memberId, household_id: made.householdId };
  });
}

async function householdForShareToken(token) {
  const { rows } = await getPool().query('SELECT household_id FROM chores WHERE share_token = $1', [token]);
  return rows[0]?.household_id;
}

module.exports = {
  migrate, close, transaction, inHousehold,
  findMembership, createHousehold, createAccountMember, joinFirstHousehold, householdForShareToken,
};
