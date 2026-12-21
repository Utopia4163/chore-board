'use strict';

// The privacy and terms page: shown, accepted when creating or joining, and accepted again when it changes.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startApp } = require('./helpers');

let t; let file;
const PASSWORD = 'correct horse battery';

test.before(async () => {
  t = await startApp({ env: { HOUSEHOLD_CREATION: 'open' } });
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-privacy-')), 'privacy.md');
});
test.after(() => { delete process.env.PRIVACY_FILE; return t.stop(); });

function browser() {
  const jar = new Map();
  const send = async (method, url, body) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await t.as(null, method, url, body, cookie ? { cookie } : {});
    for (const line of res.headers.getSetCookie()) {
      const [k, ...v] = line.split(';')[0].split('=');
      if (v.join('=')) jar.set(k, v.join('=')); else jar.delete(k);
    }
    return res;
  };
  return { get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}), patch: (u, b) => send('PATCH', u, b) };
}
const ok = (res, status = 200) => { assert.strictEqual(res.status, status, res.text); return res.json; };
const write = (text) => { fs.writeFileSync(file, text); process.env.PRIVACY_FILE = file; };

test('without a page configured nothing changes', async () => {
  delete process.env.PRIVACY_FILE;
  assert.strictEqual((await t.as(null, 'GET', '/privacy')).status, 404);
  assert.strictEqual(ok(await t.as(null, 'GET', '/api/auth/state')).privacy, null);
  ok(await t.as('pat', 'GET', '/api/chores'));
});

test('the page is shown safely and gives a version', async () => {
  write('<!-- note to the operator -->\n# House rules\n\nWe keep **very little**. <script>alert(1)</script>\n\n- one\n- two\n');
  const page = await t.as(null, 'GET', '/privacy');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /<h1>House rules<\/h1>/);
  assert.match(page.text, /<strong>very little<\/strong>/);
  assert.match(page.text, /<li>one<\/li>/);
  assert.ok(!page.text.includes('<script>'), 'markup in the text is escaped');
  assert.ok(!page.text.includes('note to the operator'), 'comments are dropped');
  const state = ok(await t.as(null, 'GET', '/api/auth/state')).privacy;
  assert.match(state.version, /^[0-9a-f]{12}$/);
  assert.strictEqual(state.title, 'House rules');
});

/** A signed-in account with a single sign-on identity and no household. */
async function ssoAccount(email) {
  const { startSession } = require('../src/sessions');
  const user = (await t.db.query('INSERT INTO users (email, created_at) VALUES ($1, $2) RETURNING id', [email, Date.now()])).rows[0];
  await t.db.query("INSERT INTO identities (issuer, subject, user_id, created_at) VALUES ('https://idp.test', $1, $2, $3)", [email, user.id, Date.now()]);
  let cookie;
  await startSession({ headers: {} }, { cookie: (n, v) => { cookie = `${n}=${v}`; } }, user.id);
  return { id: user.id, post: (u, b) => t.as(null, 'POST', u, b || {}, { cookie }), get: (u) => t.as(null, 'GET', u, undefined, { cookie }) };
}
const accepted = async (email) => (await t.db.query(
  'SELECT a.version FROM privacy_acceptances a JOIN users u ON u.id = a.user_id WHERE u.email = $1', [email])).rows[0]?.version;

test('creating or joining a household needs acceptance, and it is recorded', async () => {
  const version = ok(await t.as(null, 'GET', '/api/auth/state')).privacy.version;

  // Creating one (single sign-on account, open mode)
  const dana = await ssoAccount('dana@x.test');
  const create = { name: 'Dana', householdName: 'Danas' };
  const refused = await dana.post('/api/auth/household', create);
  assert.strictEqual(refused.status, 400);
  assert.strictEqual(refused.json.code, 'privacy');
  ok(await dana.post('/api/auth/household', { ...create, acceptPrivacy: true }), 201);
  assert.strictEqual(await accepted('dana@x.test'), version);

  ok(await t.as('pat', 'POST', '/api/me/privacy/accept', { version })); // pat, a parent from before the page existed, accepts

  // Joining with an invite, with a password (the browser sends "on" for a ticked box)
  const owner = browser();
  const invite = ok(await t.as('pat', 'POST', '/api/invites', { role: 'kid' }), 201).url.split('=')[1];
  const join = { token: invite, name: 'Kim', email: 'kim@x.test', password: PASSWORD };
  assert.strictEqual((await owner.post('/api/auth/invite/accept', join)).status, 400);
  ok(await owner.post('/api/auth/invite/accept', { ...join, acceptPrivacy: 'on' }), 201);
  assert.strictEqual(await accepted('kim@x.test'), version);

  // Joining with an invite after single sign-on
  const eve = await ssoAccount('eve@x.test');
  const second = ok(await t.as('pat', 'POST', '/api/invites', { role: 'kid' }), 201).url.split('=')[1];
  assert.strictEqual((await eve.post('/api/auth/invite/join', { token: second, name: 'Eve' })).code, undefined);
  ok(await eve.post('/api/auth/invite/join', { token: second, name: 'Eve', acceptPrivacy: true }), 201);
  assert.strictEqual(await accepted('eve@x.test'), version);
});

test('when the page changes, parents accept again; kids are not stopped', async () => {
  const current = ok(await t.as(null, 'GET', '/api/auth/state')).privacy.version;
  ok(await t.as('pat', 'GET', '/api/chores'));                                  // pat accepted this version above
  assert.strictEqual((await t.as('pat', 'POST', '/api/me/privacy/accept', { version: 'stale' })).status, 409);

  write(fs.readFileSync(file, 'utf8') + '\nOne more promise.\n');             // the page changes
  ok(await t.as('kim', 'GET', '/api/chores'));                                  // a kid is never stopped
  assert.strictEqual((await t.as('pat', 'GET', '/api/chores')).json.code, 'privacy_required');
  const next = ok(await t.as(null, 'GET', '/api/auth/state')).privacy.version;
  assert.notStrictEqual(next, current);
  ok(await t.as('pat', 'POST', '/api/me/privacy/accept', { version: next }));
  ok(await t.as('pat', 'GET', '/api/chores'));
});

test('switching the page off lets everyone back in', async () => {
  write(fs.readFileSync(file, 'utf8') + '\nAnd another.\n');
  assert.strictEqual((await t.as('pat', 'GET', '/api/chores')).status, 403);
  delete process.env.PRIVACY_FILE;
  ok(await t.as('pat', 'GET', '/api/chores'));
});
