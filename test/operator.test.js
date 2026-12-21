'use strict';

// Invite-only household creation, the operator page, suspension and deletion.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
const PASSWORD = 'correct horse battery';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');

test.before(async () => {
  t = await startApp({ env: { HOUSEHOLD_CREATION: 'invite', OPERATOR_EMAILS: 'Olly@x.test, nobody@x.test' } });
});
test.after(() => t.stop());

function browser() {
  const jar = new Map();
  const send = async (method, url, body, headers = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await t.as(null, method, url, body, { ...(cookie && { cookie }), ...headers });
    for (const line of res.headers.getSetCookie()) {
      const [k, ...v] = line.split(';')[0].split('=');
      if (v.join('=')) jar.set(k, v.join('=')); else jar.delete(k);
    }
    return res;
  };
  return {
    get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}), del: (u, b) => send('DELETE', u, b),
    patch: (u, b) => send('PATCH', u, b), upload: (u, buf, type) => send('POST', u, buf, { 'content-type': type }),
  };
}
const ok = (res, status = 200) => { assert.strictEqual(res.status, status, res.text); return res.json; };
const tokenOf = (url) => url.split('#household=')[1];
const signup = (b, name, email, link) => b.post('/api/auth/signup', {
  householdName: name, name, email, password: PASSWORD, ...(link && { householdLink: link }),
});

/** A signed-in account with no household and a single sign-on identity (so a verified e-mail). */
async function ssoAccount(email) {
  const { startSession } = require('../src/sessions');
  const user = (await t.db.query('INSERT INTO users (email, created_at) VALUES ($1, $2) RETURNING id', [email, Date.now()])).rows[0];
  await t.db.query("INSERT INTO identities (issuer, subject, user_id, created_at) VALUES ('https://idp.test', $1, $2, $3)", [email, user.id, Date.now()]);
  let cookie;
  await startSession({ headers: {} }, { cookie: (n, v) => { cookie = `${n}=${v}`; } }, user.id);
  const b = browser();
  const call = (method, url, body) => t.as(null, method, url, body, { cookie });
  return { id: user.id, get: (u) => call('GET', u), post: (u, b2) => call('POST', u, b2 || {}), del: (u, b2) => call('DELETE', u, b2) };
}

const olly = browser(); // the operator, who is also the first household's owner
let linkUrl; let op;

test('the first household is free; later ones need an operator link', async () => {
  ok(await signup(olly, 'Ollys', 'olly@x.test'), 201);
  const guest = browser();
  const refused = await signup(guest, 'Pats', 'pat@x.test');
  assert.strictEqual(refused.status, 403);
  assert.match(refused.json.error, /household link/);
  assert.strictEqual((await signup(guest, 'Pats', 'pat@x.test', 'not-a-real-token-at-all')).status, 403);
  const state = ok(await guest.get('/api/auth/state'));
  assert.deepStrictEqual([state.canCreateHousehold, state.creation], [false, 'invite']);
});

test('only the operator reaches the operator page', async () => {
  // The password account of a listed e-mail is not trusted on a public address: nothing proves the e-mail is theirs.
  assert.strictEqual((await olly.get('/api/operator/households')).status, 404);
  assert.strictEqual((await browser().get('/api/operator/households')).status, 404);
  op = await ssoAccount('olly-sso@x.test');
  assert.strictEqual((await op.get('/api/operator/households')).status, 404);    // verified, but not listed
  await t.db.query("UPDATE users SET email = 'OLLY@x.test' WHERE id = $1", [op.id]);   // listed (any case)
  await t.db.query("UPDATE users SET email = 'olly-pw@x.test' WHERE email = 'olly@x.test'"); // the household owner moves aside
  op = await ssoAccount('nobody@x.test');
  const households = ok(await op.get('/api/operator/households')).households;
  assert.deepStrictEqual(households.map((h) => h.name), ['Ollys']);
  assert.deepStrictEqual(Object.keys(households[0]).sort(),
    ['createdAt', 'id', 'lastActivity', 'members', 'name', 'ownerEmail', 'storageBytes', 'suspended']);
  assert.strictEqual(households[0].members, 1);
  assert.strictEqual(ok(await op.get('/api/auth/state')).operator, true);
  assert.strictEqual(ok(await op.get('/api/auth/state')).hasHousehold, false);     // the operator needs no household
});

test('a link makes one household, once, within seven days', async () => {
  const made = ok(await op.post('/api/operator/links', { note: 'for the Pats' }), 201);
  linkUrl = made.url;
  assert.match(linkUrl, /#household=[\w-]{20,}$/);
  const pending = ok(await op.get('/api/operator/links')).links;
  assert.deepStrictEqual(pending.map((l) => l.note), ['for the Pats']);
  assert.ok(Math.abs(pending[0].expiresAt - (Date.now() + 7 * 86400_000)) < 60_000);
  assert.strictEqual((await t.db.query("SELECT 1 FROM household_links WHERE token_hash = $1", [linkUrl])).rowCount, 0); // only a hash is stored

  assert.strictEqual((await browser().post('/api/auth/household-link', { token: tokenOf(linkUrl) })).status, 200);
  assert.strictEqual((await browser().post('/api/auth/household-link', { token: 'nope' })).status, 404);

  const pat = browser();
  ok(await signup(pat, 'Pats', 'pat@x.test', tokenOf(linkUrl)), 201);
  assert.strictEqual(ok(await pat.get('/api/me')).household.name, 'Pats');
  assert.strictEqual((await signup(browser(), 'Again', 'again@x.test', tokenOf(linkUrl))).status, 403);       // used up
  assert.strictEqual((await browser().post('/api/auth/household-link', { token: tokenOf(linkUrl) })).status, 404);
  const row = (await t.db.query('SELECT used_at, used_household_id FROM household_links')).rows[0];
  assert.ok(row.used_at && row.used_household_id);
  assert.deepStrictEqual(ok(await op.get('/api/operator/links')).links, []);
});

test('a link works for a single sign-on account without a household, and a failed creation does not use it up', async () => {
  const guest = await ssoAccount('dana@x.test');
  const url = ok(await op.post('/api/operator/links', {}), 201).url;
  assert.strictEqual((await guest.post('/api/auth/household', { name: 'Dana', householdName: 'Danas' })).status, 403); // no link
  assert.strictEqual((await guest.post('/api/auth/household', { name: '', householdName: 'Danas', householdLink: tokenOf(url) })).status, 400);
  assert.strictEqual((await op.get('/api/operator/links')).json.links.length, 1);            // still usable
  ok(await guest.post('/api/auth/household', { name: 'Dana', householdName: 'Danas', householdLink: tokenOf(url) }), 201);
  assert.strictEqual((await op.get('/api/operator/links')).json.links.length, 0);
});

test('links can be cancelled and expire', async () => {
  const cancelled = ok(await op.post('/api/operator/links', {}), 201).url;
  const id = ok(await op.get('/api/operator/links')).links[0].id;
  ok(await op.del(`/api/operator/links/${id}`));
  assert.strictEqual((await signup(browser(), 'X', 'x@x.test', tokenOf(cancelled))).status, 403);
  assert.strictEqual((await op.del(`/api/operator/links/${id}`)).status, 404);

  const old = ok(await op.post('/api/operator/links', {}), 201).url;
  await t.db.query('UPDATE household_links SET expires_at = $1 WHERE used_at IS NULL', [Date.now() - 1000]);
  assert.strictEqual((await signup(browser(), 'Y', 'y@x.test', tokenOf(old))).status, 403);
  assert.deepStrictEqual(ok(await op.get('/api/operator/links')).links, []);
});

test('the server cap still applies to links', async () => {
  const url = ok(await op.post('/api/operator/links', {}), 201).url;
  process.env.MAX_HOUSEHOLDS = '3';
  try {
    assert.strictEqual((await signup(browser(), 'Full', 'full@x.test', tokenOf(url))).status, 403);
  } finally { delete process.env.MAX_HOUSEHOLDS; }
  ok(await signup(browser(), 'Fits', 'fits@x.test', tokenOf(url)), 201);
});

test('a suspended household is locked out; its owner can still export; links stop', async () => {
  const owner = browser(); const member = browser();
  const url = ok(await op.post('/api/operator/links', {}), 201).url;
  ok(await signup(owner, 'Sus', 'sus@x.test', tokenOf(url)), 201);
  const invite = ok(await owner.post('/api/invites', { role: 'kid' }), 201).url;
  ok(await member.post('/api/auth/invite/accept', { token: invite.split('=')[1], name: 'Kid', email: 'kid@x.test', password: PASSWORD }), 201);
  ok(await owner.patch('/api/household', { shareLinks: true }));
  const chore = ok(await owner.post('/api/chores', { title: 'Secret job', rewardType: 'points', rewardAmount: 1 }), 201).chore;
  ok(await owner.upload(`/api/chores/${chore.id}/media`, PNG, 'image/png'), 201);
  const { token } = ok(await owner.post(`/api/chores/${chore.id}/share`));
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 200);
  const id = ok(await op.get('/api/operator/households')).households.find((h) => h.name === 'Sus').id;
  const listed = ok(await op.get('/api/operator/households')).households.find((h) => h.id === id);
  assert.deepStrictEqual([listed.members, listed.ownerEmail, listed.storageBytes], [2, 'sus@x.test', PNG.length]);
  assert.ok(!JSON.stringify(listed).includes('Secret job'));

  ok(await op.post(`/api/operator/households/${id}/suspend`));
  for (const who of [owner, member]) {
    const res = await who.get('/api/chores');
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.json.code, 'suspended');
    assert.strictEqual((await who.post('/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1 })).status, 403);
  }
  assert.strictEqual((await owner.get('/api/chores')).json.canExport, true);
  assert.strictEqual((await member.get('/api/chores')).json.canExport, false);
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 404);
  assert.strictEqual((await member.get('/api/household/export')).status, 403);
  const exp = await owner.get('/api/household/export');
  assert.strictEqual(exp.status, 200);
  assert.strictEqual(ok(await op.get('/api/operator/households')).households.find((h) => h.id === id).suspended, true);

  // They can still sign in and out; lifting it gives everything back.
  assert.strictEqual((await owner.post('/api/auth/logout')).status, 200);
  ok(await owner.post('/api/auth/login', { email: 'sus@x.test', password: PASSWORD }));
  ok(await op.post(`/api/operator/households/${id}/unsuspend`));
  assert.strictEqual((await owner.get('/api/chores')).status, 200);
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 200);
});

test('the operator deletes a household by typing its name', async () => {
  const households = ok(await op.get('/api/operator/households')).households;
  const target = households.find((h) => h.name === 'Sus');
  assert.strictEqual((await op.del(`/api/operator/households/${target.id}`, { confirm: 'wrong' })).status, 400);
  assert.strictEqual((await op.del('/api/operator/households/999999', { confirm: 'x' })).status, 404);
  assert.ok(t.mediaFiles().some((k) => k.startsWith(`${target.id}/`)));
  ok(await op.del(`/api/operator/households/${target.id}`, { confirm: 'Sus' }));
  assert.ok(!ok(await op.get('/api/operator/households')).households.some((h) => h.id === target.id));
  assert.ok(!t.mediaFiles().some((k) => k.startsWith(`${target.id}/`)));
});
