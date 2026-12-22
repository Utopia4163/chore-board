'use strict';

// Invite mode: household links made for one e-mail address, and no account for
// an uninvited single sign-on.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');
const { startProvider } = require('./fake-provider');

let t;
let provider;
const PASSWORD = 'correct horse battery';

test.before(async () => {
  provider = await startProvider();
  Object.assign(process.env, {
    OIDC_ISSUER: provider.issuer, OIDC_CLIENT_ID: provider.clientId, OIDC_CLIENT_SECRET: provider.clientSecret,
  });
  t = await startApp({ env: { HOUSEHOLD_CREATION: 'invite', OPERATOR_EMAILS: 'olly@x.test' } });
});
test.after(async () => {
  for (const k of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) delete process.env[k];
  await t.stop();
  provider.close();
});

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
  return { get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}) };
}

async function google(b, sub, email, permit) {
  const { url } = (await b.post('/api/auth/oidc/start', permit ? { permit } : {})).json;
  const { code, state, redirectUri } = provider.approve(url, { sub, email, email_verified: true });
  const res = await b.get(`${new URL(redirectUri).pathname}?code=${code}&state=${state}`);
  return res.headers.get('location');
}
const users = async () => (await t.db.query('SELECT COUNT(*) AS n FROM users')).rows[0].n;
const signup = (email, householdLink) => browser().post('/api/auth/signup',
  { householdName: 'H', name: 'N', email, password: PASSWORD, householdLink });

const op = browser();
const invite = async (email) => (await op.post('/api/operator/links', { email })).json.url.split('#household=')[1];

test('the operator, set at deployment, needs no invitation', async () => {
  assert.strictEqual((await signup('first@x.test')).status, 201);
  assert.strictEqual(await google(op, 'olly', 'olly@x.test'), '/');
  assert.strictEqual((await op.get('/api/operator/links')).status, 200);
});

test('an uninvited sign-on gets no account', async () => {
  const before = await users();
  for (const permit of [undefined, 'made-up-token']) {
    assert.strictEqual(await google(browser(), 'stranger', 'stranger@x.test', permit), '/#sign-in-error=not_invited');
  }
  assert.strictEqual(await users(), before);
});

test('a link made for an address works for that address only', async () => {
  const token = await invite('Pat@X.test');
  assert.strictEqual((await browser().post('/api/auth/household-link', { token })).json.email, 'pat@x.test');
  assert.strictEqual((await op.get('/api/operator/links')).json.links[0].email, 'pat@x.test');
  assert.strictEqual((await signup('other@x.test', token)).status, 403);
  assert.strictEqual(await google(browser(), 'other', 'other@x.test', token), '/#sign-in-error=not_invited');

  const pat = browser();
  assert.strictEqual(await google(pat, 'pat', 'pat@x.test', token), '/');
  const made = await pat.post('/api/auth/household', { name: 'Pat', householdName: 'Pats', householdLink: token });
  assert.strictEqual(made.status, 201, made.text);

  const second = await invite('sam@x.test');
  assert.strictEqual((await signup('SAM@x.test', second)).status, 201);
});

test('a parent invite lets a new person sign on', async () => {
  const pat = browser();
  assert.strictEqual(await google(pat, 'pat', 'pat@x.test'), '/'); // an existing account needs nothing
  const { url } = (await pat.post('/api/invites', { role: 'kid' })).json;
  assert.strictEqual(await google(browser(), 'kid', 'kid@x.test', url.split('#invite=')[1]), '/');
});

test('a bad address is refused', async () => {
  assert.strictEqual((await op.post('/api/operator/links', { email: 'nonsense' })).status, 400);
});
