'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_DATABASE_URL || 'postgres://choreboard:choreboard@127.0.0.1:5432/choreboard';

async function admin(sql) {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try { await client.query(sql); } finally { await client.end(); }
}

/** Start the app on a fresh database and data directory; returns helpers to drive it over HTTP. */
async function startApp() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chore-board-test-'));
  process.env.DATA_DIR = dataDir;
  process.env.APP_URL = 'https://chores.example.test/';
  const database = `cbtest_${crypto.randomBytes(6).toString('hex')}`;
  await admin(`CREATE DATABASE ${database}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  process.env.DATABASE_URL = url.toString();
  const db = require('../src/db');
  await db.migrate();

  const app = require('../src/app');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** Make a request as the given person (temporary identity). */
  async function as(who, method, url, body, headers = {}) {
    process.env.TEMP_IDENTITY_EMAIL = who ? `${who}@example.test` : '';
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, {
      method,
      headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...headers },
      body: raw ? body : body && JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json };
  }

  async function stop() {
    server.closeAllConnections();
    server.close();
    await db.close();
    await admin(`DROP DATABASE ${database} WITH (FORCE)`);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { as, stop, db, dataDir, mediaDir: path.join(dataDir, 'media') };
}

module.exports = { startApp };
