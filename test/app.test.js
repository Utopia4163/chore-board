'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chore-board-test-'));
process.env.DATA_DIR = dataDir;
process.env.APP_URL = 'https://chores.example.test/';
process.env.TEMP_IDENTITY_EMAIL = 'pat@example.test';

const app = require('../src/app');
let server;
let base;

test.before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function call(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}

test('health check answers without opening the database', async () => {
  const res = await call('GET', '/api/health');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.ok, true);
  assert.ok(!fs.existsSync(path.join(dataDir, 'chore-board.db')));
});

test('the app shell, manifest and service worker are served from the root', async () => {
  assert.match((await call('GET', '/')).text, /href="\/manifest\.webmanifest"/);
  assert.strictEqual(JSON.parse((await call('GET', '/manifest.webmanifest')).text).start_url, '/');
  const sw = await call('GET', '/sw.js');
  assert.match(sw.text, /'\/app\.js'/);
  assert.doesNotMatch(sw.text, /BASE/);
});

test('the first person is a parent and identity headers are ignored', async () => {
  const res = await call('GET', '/api/me', null, { 'x-auth-request-email': 'intruder@example.test' });
  assert.strictEqual(res.json.member.email, 'pat@example.test');
  assert.strictEqual(res.json.member.role, 'parent');
});

test('post, claim, finish and approve a job credits the ledger', async () => {
  const posted = await call('POST', '/api/chores', { title: 'Sweep', rewardType: 'points', rewardAmount: 5 });
  assert.ok(posted.status < 300, posted.text);
  const { id } = posted.json.chore;
  for (const step of ['claim', 'done', 'approve']) {
    const res = await call('POST', `/api/chores/${id}/${step}`, {});
    assert.strictEqual(res.status, 200, `${step}: ${res.text}`);
  }
  const me = await call('GET', '/api/me');
  assert.strictEqual(me.json.balances.points, 5);
});

test('share pages build absolute links from APP_URL', async () => {
  const posted = await call('POST', '/api/chores', { title: 'Mow', rewardType: 'money', rewardAmount: 1000 });
  const shared = await call('POST', `/api/chores/${posted.json.chore.id}/share`, {});
  assert.ok(shared.json.token, shared.text);
  const page = await call('GET', `/share/${shared.json.token}`);
  assert.ok(page.text.includes(`content="https://chores.example.test/share/${shared.json.token}"`));
});

test('without a temporary identity the API refuses requests', async () => {
  const saved = process.env.TEMP_IDENTITY_EMAIL;
  delete process.env.TEMP_IDENTITY_EMAIL;
  try {
    assert.strictEqual((await call('GET', '/api/me')).status, 401);
  } finally {
    process.env.TEMP_IDENTITY_EMAIL = saved;
  }
});
