'use strict';

// Single sign-on against a fake provider.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');
const { startProvider } = require('./fake-provider');

let t;
let provider;

function browser() {
  const jar = new Map();
  const send = async (method, url, body, headers = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await t.as(null, method, url, body, { ...(cookie && { cookie }), ...headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [k, ...v] = pair.split('=');
      if (v.join('=')) jar.set(k, v.join('=')); else jar.delete(k);
    }
    return res;
  };
  return { get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}), jar };
}

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const PASSWORD = 'correct horse battery';

/** Sign in at the provider as `claims`; returns where the browser ends up. */
async function viaProvider(b, claims, { connect = false } = {}) {
  const { url } = ok(await b.post('/api/auth/oidc/start', connect ? { connect: true } : {}));
  const { code, state, redirectUri } = provider.approve(url, claims);
  const callback = new URL(redirectUri);
  const res = await b.get(`${callback.pathname}?code=${code}&state=${state}`);
  assert.strictEqual(res.status, 303);
  return res.headers.get('location');
}

const person = (sub, email, extra = {}) => ({ sub, email, email_verified: true, name: sub, ...extra });

test.before(async () => {
  provider = await startProvider();
  Object.assign(process.env, {
    OIDC_ISSUER: provider.issuer, OIDC_CLIENT_ID: provider.clientId, OIDC_CLIENT_SECRET: provider.clientSecret,
  });
  t = await startApp();
});
test.after(async () => {
  for (const k of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'LOCAL_SIGN_IN', 'HOUSEHOLD_CREATION']) delete process.env[k];
  await t.stop();
  provider.close();
});

test('the sign-in screen is told which methods exist', async () => {
  const state = ok(await browser().get('/api/auth/state'));
  assert.deepStrictEqual([state.local, state.oidc], [true, { name: 'single sign-on' }]);
});

test('the first person to sign in with the provider makes the household', async () => {
  const b = browser();
  assert.strictEqual(await viaProvider(b, person('google-1', 'Ann@Gmail.test')), '/');
  assert.strictEqual(b.jar.get('cb_oidc'), undefined);
  let state = ok(await b.get('/api/auth/state'));
  assert.deepStrictEqual([state.signedIn, state.hasHousehold, state.canCreateHousehold], [true, false, true]);
  assert.strictEqual((await b.get('/api/me')).status, 403);

  ok(await b.post('/api/auth/household', { name: 'Ann', householdName: 'The Anns', currency: 'CHF', timeZone: 'Europe/Zurich' }), 201);
  const me = ok(await b.get('/api/me'));
  assert.deepStrictEqual([me.member.email, me.member.role, me.household.currency], ['ann@gmail.test', 'parent', 'CHF']);
  assert.strictEqual(me.household.isOwner, true);

  // Signing in again finds the same account.
  const again = browser();
  await viaProvider(again, person('google-1', 'ann@gmail.test'));
  assert.strictEqual(ok(await again.get('/api/me')).member.id, me.member.id);
  state = ok(await again.get('/api/auth/state'));
  assert.deepStrictEqual(state.connected, { oidc: true, password: false });
  assert.strictEqual((await again.post('/api/auth/household', { name: 'Ann' })).status, 409);
});

test('with household creation closed, a newcomer needs an invite link', async () => {
  const owner = browser();
  await viaProvider(owner, person('google-1', 'ann@gmail.test'));
  const { url } = ok(await owner.post('/api/invites', { role: 'kid' }), 201);
  const token = url.split('=')[1];

  const bea = browser();
  await viaProvider(bea, person('google-2', 'bea@gmail.test'));
  assert.strictEqual(ok(await bea.get('/api/auth/state')).canCreateHousehold, false);
  assert.strictEqual((await bea.post('/api/auth/household', { name: 'Bea' })).status, 403);
  assert.strictEqual((await bea.post('/api/auth/invite/join', { token: 'nope', name: 'Bea' })).status, 404);
  ok(await bea.post('/api/auth/invite/join', { token, name: 'Bea' }), 201);
  const me = ok(await bea.get('/api/me')).member;
  assert.deepStrictEqual([me.name, me.role], ['Bea', 'kid']);
  assert.strictEqual((await browser().post('/api/auth/invite/join', { token, name: 'x' })).status, 401);
  assert.strictEqual((await owner.post('/api/auth/invite/join', { token, name: 'x' })).status, 404); // used up
});

test('an email already used by another account is never linked automatically', async () => {
  const pass = browser();
  await t.as(null, 'POST', '/api/invites'); // not signed in: ignored
  const owner = browser();
  await viaProvider(owner, person('google-1', 'ann@gmail.test'));
  const { url } = ok(await owner.post('/api/invites', { role: 'kid' }), 201);
  ok(await pass.post('/api/auth/invite/accept', { token: url.split('=')[1], name: 'Cy', email: 'cy@x.test', password: PASSWORD }), 201);

  const other = browser();
  assert.match(await viaProvider(other, person('google-9', 'cy@x.test')), /^\/#sign-in-error=email_taken$/);
  assert.strictEqual(ok(await other.get('/api/auth/state')).signedIn, false);
});

test('an unverified or missing email cannot make an account', async () => {
  for (const claims of [person('g-x', 'x@gmail.test', { email_verified: false }), { sub: 'g-y' }]) {
    assert.strictEqual(await viaProvider(browser(), claims), '/#sign-in-error=no_email');
  }
});

test('connecting happens only while signed in, once per provider', async () => {
  const cy = browser();
  ok(await cy.post('/api/auth/login', { email: 'cy@x.test', password: PASSWORD }));
  assert.strictEqual(await viaProvider(cy, person('google-cy', 'cy@gmail.test'), { connect: true }), '/');
  assert.deepStrictEqual(ok(await cy.get('/api/auth/state')).connected, { oidc: true, password: true });

  const viaGoogle = browser(); // same account, other method, other email
  await viaProvider(viaGoogle, person('google-cy', 'whatever@gmail.test'));
  assert.strictEqual(ok(await viaGoogle.get('/api/me')).member.email, 'cy@x.test');

  assert.strictEqual((await browser().post('/api/auth/oidc/start', { connect: true })).status, 401);
  // An identity that belongs to someone else cannot be taken.
  assert.strictEqual(await viaProvider(cy, person('google-1', 'ann@gmail.test'), { connect: true }), '/#sign-in-error=already_connected');
  // A second account at the same provider cannot be added.
  assert.strictEqual(await viaProvider(cy, person('google-cy-2', 'cy2@gmail.test'), { connect: true }), '/#sign-in-error=already_connected');
});

test('a single sign-on account can add a password', async () => {
  const bea = browser();
  await viaProvider(bea, person('google-2', 'bea@gmail.test'));
  assert.strictEqual((await bea.post('/api/auth/password', { password: 'short' })).status, 400);
  ok(await bea.post('/api/auth/password', { password: PASSWORD }));
  assert.strictEqual((await bea.post('/api/auth/password', { password: PASSWORD })).status, 409);
  ok(await browser().post('/api/auth/login', { email: 'bea@gmail.test', password: PASSWORD }));
});

test('a sign-in that was not started here, was replayed or went wrong is refused', async () => {
  const a = browser();
  const { url } = ok(await a.post('/api/auth/oidc/start'));
  const { code, state, redirectUri } = provider.approve(url, person('google-evil', 'evil@gmail.test'));
  const callback = `${new URL(redirectUri).pathname}?code=${code}&state=${state}`;

  const stranger = browser(); // another browser holding the link
  assert.strictEqual((await stranger.get(callback)).headers.get('location'), '/#sign-in-error=failed');
  assert.strictEqual(ok(await stranger.get('/api/auth/state')).signedIn, false);

  assert.strictEqual((await a.get(callback)).headers.get('location'), '/');
  const replay = browser();
  replay.jar.set('cb_oidc', state);
  assert.strictEqual((await replay.get(callback)).headers.get('location'), '/#sign-in-error=failed');

  const denied = browser();
  const started = ok(await denied.post('/api/auth/oidc/start'));
  const s = new URL(started.url).searchParams.get('state');
  assert.strictEqual((await denied.get(`/api/auth/oidc/callback?error=access_denied&state=${s}`)).headers.get('location'), '/#sign-in-error=cancelled');

  const forged = browser(); // a code the provider never issued
  const f = ok(await forged.post('/api/auth/oidc/start'));
  const fs = new URL(f.url).searchParams.get('state');
  assert.strictEqual((await forged.get(`/api/auth/oidc/callback?code=bogus&state=${fs}`)).headers.get('location'), '/#sign-in-error=failed');
});

test('people who signed in and joined nothing are dropped after a week', async (ctx) => {
  const drifter = browser();
  await viaProvider(drifter, person('google-drift', 'drift@gmail.test'));
  assert.strictEqual((await t.db.query("SELECT 1 FROM users WHERE email = 'drift@gmail.test'")).rowCount, 1);
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 86400_000 });
  await viaProvider(browser(), person('google-later', 'later@gmail.test'));
  assert.strictEqual((await t.db.query("SELECT 1 FROM users WHERE email = 'drift@gmail.test'")).rowCount, 0);
  assert.strictEqual((await t.db.query("SELECT 1 FROM users WHERE email = 'ann@gmail.test'")).rowCount, 1);
});

test('turning password sign-in off leaves only single sign-on', async () => {
  process.env.LOCAL_SIGN_IN = 'false';
  const b = browser();
  assert.strictEqual(ok(await b.get('/api/auth/state')).local, false);
  assert.strictEqual((await b.post('/api/auth/login', { email: 'cy@x.test', password: PASSWORD })).status, 403);
  assert.strictEqual((await b.post('/api/auth/signup', { name: 'a', email: 'a@x.test', password: PASSWORD })).status, 403);
  assert.strictEqual((await b.post('/api/auth/reset', { token: 'x' })).status, 403);
  await viaProvider(b, person('google-1', 'ann@gmail.test'));
  assert.strictEqual((await b.post('/api/auth/password', { password: PASSWORD })).status, 403);
  const ann = ok(await b.get('/api/members')).members.find((m) => m.name === 'Ann');
  assert.strictEqual((await b.post(`/api/members/${ann.id + 1}/reset-link`)).status, 403);
  delete process.env.LOCAL_SIGN_IN;
});

test('open creation: single sign-on may add households even on a public address', async () => {
  process.env.HOUSEHOLD_CREATION = 'open';
  const b = browser();
  await viaProvider(b, person('google-new', 'new@gmail.test'));
  assert.strictEqual(ok(await b.get('/api/auth/state')).canCreateHousehold, true);
  assert.strictEqual(ok(await browser().get('/api/auth/state')).canCreateHousehold, false); // local sign-up stays closed here
  ok(await b.post('/api/auth/household', { name: 'New', householdName: 'Second' }), 201);
  assert.deepStrictEqual(ok(await b.get('/api/members')).members.map((m) => m.name), ['New']);
  delete process.env.HOUSEHOLD_CREATION;
});

test('settings that would leave nobody able to sign in are caught', () => {
  const { signInProblem } = require('../src/config');
  const saved = { ...process.env };
  delete process.env.OIDC_ISSUER;
  delete process.env.OIDC_CLIENT_ID;
  delete process.env.OIDC_CLIENT_SECRET;
  process.env.LOCAL_SIGN_IN = 'off';
  assert.match(signInProblem(), /nobody could sign in/);
  process.env.OIDC_ISSUER = 'https://accounts.google.com';
  assert.match(signInProblem(), /CLIENT_ID/);
  process.env.OIDC_CLIENT_ID = 'a'; process.env.OIDC_CLIENT_SECRET = 'b';
  assert.strictEqual(signInProblem(), null);
  assert.strictEqual(require('../src/config').oidcSettings().name, 'Google');
  Object.assign(process.env, saved);
});

test('the screen is told when the provider button is for invites only', async () => {
  process.env.OIDC_BUTTON = 'invite';
  try {
    const state = ok(await browser().get('/api/auth/state'));
    assert.strictEqual(state.oidc.inviteOnly, true);
  } finally {
    delete process.env.OIDC_BUTTON;
  }
});
