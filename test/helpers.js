'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const { startFakeS3 } = require('./fake-s3');

const ADMIN_URL = process.env.TEST_DATABASE_URL || 'postgres://choreboard:choreboard@127.0.0.1:5432/choreboard';

async function admin(sql) {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}

/** Start the app on a fresh database and data directory; returns helpers to drive it over HTTP. */
async function startApp({ appUrl = 'https://chores.example.test/', env = {} } = {}) {
  process.env.RATE_LIMITS = 'off'; // tests make hundreds of requests from one address; limits have their own tests
  Object.assign(process.env, env);
  // TEST_MEDIA_DRIVER=s3 runs the whole suite against a fake S3 server instead of the disk.
  let s3;
  if (process.env.TEST_MEDIA_DRIVER === 's3') {
    s3 = await startFakeS3();
    Object.assign(process.env, {
      MEDIA_DRIVER: 's3', S3_ENDPOINT: s3.endpoint, S3_BUCKET: 'media', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
    });
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chore-board-test-'));
  process.env.DATA_DIR = dataDir;
  process.env.APP_URL = appUrl;
  const database = `cbtest_${crypto.randomBytes(6).toString('hex')}`;
  await admin(`CREATE DATABASE ${database}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  const db = require('../src/db');
  await db.migrate();

  const app = require('../src/app');
  const { startSession } = require('../src/sessions');
  const userIds = new Map(); // by short name

  /** A signed-in person by short name: the first makes the household, later ones join as kids. */
  async function cookieFor(who) {
    const email = `${who}@example.test`;
    const name = who.charAt(0).toUpperCase() + who.slice(1);
    let userId = userIds.get(who)
      || (await db.query('SELECT id FROM users WHERE email = $1', [email])).rows[0]?.id;
    if (!userId) {
      userId = await db.transaction(async (client) => {
        await db.lockHouseholdCreation(client);
        const first = (await client.query('SELECT id FROM households ORDER BY id LIMIT 1')).rows[0];
        if (first) return (await db.createAccountMember(client, { householdId: first.id, email, name, role: 'kid' })).user_id;
        return (await db.createHousehold(client, { name: 'My household', ownerEmail: email, ownerName: name })).userId;
      });
    }
    userIds.set(who, userId);
    // A new session each time, so tests that move the clock never hold a stale one.
    let cookie;
    await startSession({ headers: {} }, { cookie: (n, v) => { cookie = `${n}=${v}`; } }, userId);
    return cookie;
  }
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** Make a request as the given person, or signed out. */
  async function as(who, method, url, body, headers = {}) {
    if (who) headers = { cookie: await cookieFor(who), ...headers };
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, {
      method,
      redirect: 'manual',
      headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...headers },
      body: raw ? body : body && JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json, headers: res.headers };
  }

  /** The membership row behind a short name. */
  const membership = async (who) => (await db.query(
    'SELECT m.id, m.household_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1',
    [`${who}@example.test`])).rows[0];

  async function stop() {
    server.closeAllConnections();
    server.close();
    await db.close();
    await admin(`DROP DATABASE ${database} WITH (FORCE)`);
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const key of Object.keys(env)) delete process.env[key];
    await s3?.stop();
  }

  /** Every stored media file as "<household>/<file>", whichever driver is in use. */
  const mediaFiles = () => {
    if (s3) return s3.keys('media');
    const dir = path.join(dataDir, 'media');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  };

  return { as, stop, db, membership, base, dataDir, mediaFiles };
}

module.exports = { startApp };
