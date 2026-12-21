'use strict';

// Local accounts, sessions, invite and reset links, over real HTTP.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
const PASSWORD = 'correct horse battery';

/** A browser: keeps its cookie between requests. */
function browser() {
  let cookie = '';
  const send = async (method, url, body, headers = {}) => {
    const res = await t.as(null, method, url, body, { ...(cookie && { cookie }), ...headers });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    res.setCookie = set;
    return res;
  };
  return {
    get: (url) => send('GET', url),
    post: (url, body, headers) => send('POST', url, body || {}, headers),
    patch: (url, body) => send('PATCH', url, body),
    cookie: () => cookie,
  };
}

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const tokenOf = (url) => url.split('=')[1];
const login = (email, password = PASSWORD) => browser().post('/api/auth/login', { email, password });
const me = async (who) => ok(await who.get('/api/me')).member;

const owner = browser();
const parent = browser();
const kid = browser();

async function join(who, inviter, role, email) {
  const { url } = ok(await inviter.post('/api/invites', { role }), 201);
  ok(await who.post('/api/auth/invite/accept', { token: tokenOf(url), name: email.split('@')[0], email, password: PASSWORD }), 201);
}

test.before(async () => { t = await startApp(); });
test.after(() => t.stop());

test('the first visitor creates the household and owns it', async () => {
  assert.strictEqual(ok(await owner.get('/api/auth/state')).canCreateHousehold, true);
  assert.strictEqual((await owner.post('/api/auth/signup', { name: 'Pat', email: 'pat@x.test', password: 'short' })).status, 400);
  const res = await owner.post('/api/auth/signup', {
    householdName: 'The Pats', name: 'Pat', email: ' Pat@X.test ', password: PASSWORD, currency: '€', timeZone: 'Europe/Paris',
  });
  ok(res, 201);
  assert.match(res.setCookie, /^__Host-cb_session=[\w-]{43};.*HttpOnly.*Secure.*SameSite=Lax/);
  const data = ok(await owner.get('/api/me'));
  assert.deepStrictEqual(data.household, { name: 'The Pats', currency: '€', timeZone: 'Europe/Paris', shareLinks: false, exportReminder: false, canImport: true, isOwner: true, starterJobs: true });
  assert.strictEqual(data.member.role, 'parent');
  assert.strictEqual(data.member.email, 'pat@x.test');

  // Stored: no password and no usable cookie.
  const user = (await t.db.query('SELECT password_hash FROM users')).rows[0];
  assert.match(user.password_hash, /^scrypt\$32768\$8\$1\$/);
  const session = (await t.db.query('SELECT token_hash FROM sessions')).rows[0];
  assert.ok(!owner.cookie().includes(session.token_hash));
});

test('by default nobody else can create a household', async () => {
  assert.strictEqual(ok(await browser().get('/api/auth/state')).canCreateHousehold, false);
  const res = await browser().post('/api/auth/signup', { name: 'Eve', email: 'eve@x.test', password: PASSWORD });
  assert.strictEqual(res.status, 403);
});

test('open sign-up on a public address is not offered to local accounts', async () => {
  process.env.HOUSEHOLD_CREATION = 'open';
  const res = await browser().post('/api/auth/signup', { name: 'Eve', email: 'eve@x.test', password: PASSWORD });
  delete process.env.HOUSEHOLD_CREATION;
  assert.strictEqual(res.status, 403);
});

test('invite links add people with their role, once', async () => {
  const { url } = ok(await owner.post('/api/invites', { role: 'kid' }), 201);
  assert.match(url, /^https:\/\/chores\.example\.test\/#invite=/);
  const token = tokenOf(url);
  assert.deepStrictEqual(ok(await browser().post('/api/auth/invite', { token })), { household: 'The Pats', role: 'kid', profile: null });
  const taken = await browser().post('/api/auth/invite/accept', { token, name: 'x', email: 'pat@x.test', password: PASSWORD });
  assert.strictEqual(taken.status, 409);
  ok(await kid.post('/api/auth/invite/accept', { token, name: 'Kim', email: 'kim@x.test', password: PASSWORD }), 201);
  assert.strictEqual((await me(kid)).role, 'kid');
  assert.strictEqual((await browser().post('/api/auth/invite', { token })).status, 404);

  await join(parent, owner, 'parent', 'lee@x.test');
  assert.strictEqual((await me(parent)).role, 'parent');
});

test('only parents invite, and only the owner invites parents', async () => {
  assert.strictEqual((await kid.post('/api/invites', { role: 'kid' })).status, 403);
  assert.strictEqual((await parent.post('/api/invites', { role: 'parent' })).status, 403);
  ok(await parent.post('/api/invites', { role: 'kid' }), 201);
});

test('an invite dies with its age or its sender’s role', async (ctx) => {
  const { url } = ok(await parent.post('/api/invites', { role: 'kid' }), 201);
  const id = (await me(parent)).id;
  ok(await owner.patch(`/api/members/${id}/role`, { role: 'kid' }));
  assert.strictEqual((await browser().post('/api/auth/invite', { token: tokenOf(url) })).status, 404);
  ok(await owner.patch(`/api/members/${id}/role`, { role: 'parent' }));
  ok(await browser().post('/api/auth/invite', { token: tokenOf(url) }));
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 86400_000 });
  assert.strictEqual((await browser().post('/api/auth/invite', { token: tokenOf(url) })).status, 404);
});

test('sign out ends the session on the server', async () => {
  const b = browser();
  ok(await b.post('/api/auth/login', { email: 'kim@x.test', password: PASSWORD }));
  const stolen = b.cookie();
  ok(await b.post('/api/auth/logout'));
  assert.strictEqual(b.cookie(), '');
  assert.strictEqual((await t.as(null, 'GET', '/api/me', undefined, { cookie: stolen })).status, 401);
  ok(await kid.get('/api/me')); // other browsers stay signed in
});

test('a session ends after 30 idle days and use keeps it alive', async (ctx) => {
  const b = browser();
  ok(await b.post('/api/auth/login', { email: 'kim@x.test', password: PASSWORD }));
  const start = Date.now();
  ctx.mock.timers.enable({ apis: ['Date'], now: start + 20 * 86400_000 });
  ok(await b.get('/api/me'));
  ctx.mock.timers.setTime(start + 45 * 86400_000);
  ok(await b.get('/api/me'));
  ctx.mock.timers.setTime(start + 76 * 86400_000);
  assert.strictEqual((await b.get('/api/me')).status, 401);
});

test('wrong passwords earn a growing delay, known email or not', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const email of ['lee@x.test', 'nobody@x.test']) {
    for (let i = 0; i < 5; i++) assert.strictEqual((await login(email, 'wrong password!')).status, 401);
    const held = await login(email);
    assert.strictEqual(held.status, 429);
    assert.strictEqual(held.headers.get('retry-after'), '30');
  }
  ctx.mock.timers.tick(31_000);
  assert.strictEqual((await login('lee@x.test', 'still wrong!!')).status, 401);
  assert.strictEqual((await login('lee@x.test')).headers.get('retry-after'), '60');
  ctx.mock.timers.tick(61_000);
  ok(await login('lee@x.test'));
  assert.strictEqual((await login('lee@x.test', 'wrong password!')).status, 401); // count cleared
});

test('parallel guesses cannot skip the delay', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => login('race@x.test', 'wrong password!')));
  assert.strictEqual(results.filter((r) => r.status === 401).length, 5);
  assert.strictEqual(results.filter((r) => r.status === 429).length, 7);
});

test('who may reset whose password', async () => {
  const [ownerId, parentId, kidId] = [(await me(owner)).id, (await me(parent)).id, (await me(kid)).id];
  const reset = (by, id) => by.post(`/api/members/${id}/reset-link`);
  assert.strictEqual((await reset(kid, parentId)).status, 403);
  assert.strictEqual((await reset(parent, ownerId)).status, 403);
  assert.strictEqual((await reset(owner, ownerId)).status, 403);
  assert.strictEqual((await reset(owner, 999999)).status, 404);
  ok(await reset(parent, kidId), 201);
  ok(await reset(owner, parentId), 201);

  // A parent's link for a kid stops working if the kid is made a parent.
  const { url } = ok(await reset(parent, kidId), 201);
  ok(await owner.patch(`/api/members/${kidId}/role`, { role: 'parent' }));
  assert.strictEqual((await browser().post('/api/auth/reset', { token: tokenOf(url) })).status, 404);
  ok(await owner.patch(`/api/members/${kidId}/role`, { role: 'kid' }));
});

test('a reset link works once and signs other browsers out', async () => {
  const { url } = ok(await parent.post(`/api/members/${(await me(kid)).id}/reset-link`), 201);
  const token = tokenOf(url);
  assert.deepStrictEqual(ok(await browser().post('/api/auth/reset', { token })), { email: 'kim@x.test' });
  const fresh = browser();
  ok(await fresh.post('/api/auth/reset/complete', { token, password: 'a brand new phrase' }));
  ok(await fresh.get('/api/me'));
  assert.strictEqual((await kid.get('/api/me')).status, 401);
  assert.strictEqual((await login('kim@x.test')).status, 401);
  ok(await login('kim@x.test', 'a brand new phrase'));
  assert.strictEqual((await browser().post('/api/auth/reset/complete', { token, password: PASSWORD })).status, 404);
});

test('the server command makes a reset link for the owner only', async () => {
  const { createOwnerReset } = require('../src/accounts');
  const made = await createOwnerReset();
  assert.strictEqual(made.email, 'pat@x.test');
  ok(await browser().post('/api/auth/reset/complete', { token: tokenOf(made.url), password: 'owner is back again' }));
  assert.deepStrictEqual(await createOwnerReset('kim@x.test'), { owners: [] });
});

test('writes from other websites are refused', async () => {
  const b = browser();
  ok(await b.post('/api/auth/login', { email: 'pat@x.test', password: 'owner is back again' }));
  const post = (headers) => b.post('/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1 }, headers);
  assert.strictEqual((await post({ origin: 'https://evil.test' })).status, 403);
  assert.strictEqual((await post({ origin: 'null' })).status, 403);
  assert.strictEqual((await post({ 'sec-fetch-site': 'same-site' })).status, 403);
  ok(await post({ origin: 'https://chores.example.test' }), 201);
  ok(await post({ origin: t.base }), 201); // reached by another name, e.g. its LAN address
  ok(await post({ 'sec-fetch-site': 'same-origin' }), 201);
  const login403 = await browser().post('/api/auth/login', {}, { origin: 'https://evil.test' });
  assert.strictEqual(login403.status, 403);
});
