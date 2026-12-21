'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Nothing is listening here: the health check must not need a database.
process.env.DATABASE_URL = 'postgres://nobody:x@127.0.0.1:1/none';
process.env.APP_URL = 'https://chores.example.test/';

const app = require('../src/app');
let server;
let base;

test.before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const get = async (url) => {
  const res = await fetch(base + url);
  return { status: res.status, text: await res.text() };
};

test('health check answers without a database', async () => {
  const res = await get('/api/health');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(JSON.parse(res.text).ok, true);
});

test('the app shell, manifest and service worker are served from the root', async () => {
  assert.match((await get('/')).text, /href="\/manifest\.webmanifest"/);
  assert.strictEqual(JSON.parse((await get('/manifest.webmanifest')).text).start_url, '/');
  const sw = await get('/sw.js');
  assert.match(sw.text, /'\/app\.js'/);
  assert.doesNotMatch(sw.text, /BASE/);
});

test('without a temporary identity the API refuses requests', async () => {
  delete process.env.TEMP_IDENTITY_EMAIL;
  assert.strictEqual((await get('/api/me')).status, 401);
});
