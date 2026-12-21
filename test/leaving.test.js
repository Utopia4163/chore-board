'use strict';

// Removing members, deleting accounts, transferring ownership, deleting a household.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { startApp } = require('./helpers');

let t;
const PASSWORD = 'correct horse battery';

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
    get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}), put: (u, b) => send('PUT', u, b),
    del: (u, b) => send('DELETE', u, b), patch: (u, b) => send('PATCH', u, b),
  };
}

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const tokenOf = (url) => url.split('=')[1];

const owner = browser();
const second = browser(); // a second parent
const kid = browser();    // Kim, with her own account
let ids = {};

async function join(who, inviter, role, name, email) {
  const { url } = ok(await inviter.post('/api/invites', { role }), 201);
  ok(await who.post('/api/auth/invite/accept', { token: tokenOf(url), name, email, password: PASSWORD }), 201);
  return ok(await who.get('/api/me')).member.id;
}

test.before(async () => {
  t = await startApp();
  ok(await owner.post('/api/auth/signup', { householdName: 'The Pats', name: 'Pat', email: 'pat@x.test', password: PASSWORD }), 201);
  ids.pat = ok(await owner.get('/api/me')).member.id;
  ids.lee = await join(second, owner, 'parent', 'Lee', 'lee@x.test');
  ids.kim = await join(kid, owner, 'kid', 'Kim', 'kim@x.test');
  ids.zoe = ok(await owner.post('/api/members', { name: 'Zoe' }), 201).member.id;
});
test.after(() => t.stop());

const roster = async (who = owner) => ok(await who.get('/api/members')).members.map((m) => m.name);

test('only the owner promotes and demotes', async () => {
  assert.strictEqual((await second.patch(`/api/members/${ids.kim}/role`, { role: 'parent' })).status, 403);
  ok(await owner.patch(`/api/members/${ids.kim}/role`, { role: 'parent' }));
  ok(await owner.patch(`/api/members/${ids.kim}/role`, { role: 'kid' }));
});

test('removing a member ends access but keeps their history', async () => {
  const earned = ok(await owner.post('/api/chores', { title: 'Earned', rewardType: 'money', rewardAmount: 300 }), 201).chore;
  ok(await kid.post(`/api/chores/${earned.id}/claim`));
  ok(await kid.post(`/api/chores/${earned.id}/done`));
  ok(await owner.post(`/api/chores/${earned.id}/approve`));
  const working = ok(await owner.post('/api/chores', { title: 'Working', rewardType: 'points', rewardAmount: 5, checklist: [{ t: 'a' }] }), 201).chore;
  ok(await kid.post(`/api/chores/${working.id}/claim`));
  ok(await kid.post(`/api/chores/${working.id}/checklist/0`));
  // a paired device, a PIN and an unused link for Kim
  const device = browser();
  ok(await device.post('/api/auth/pair/accept', { token: tokenOf(ok(await owner.post(`/api/members/${ids.kim}/pair`), 201).url) }), 201);
  ok(await owner.put(`/api/members/${ids.kim}/pin`, { pin: '1234' }));

  assert.strictEqual((await kid.del(`/api/members/${ids.kim}`)).status, 403); // kids cannot remove
  ok(await owner.del(`/api/members/${ids.kim}`));

  assert.deepStrictEqual(await roster(), ['Pat', 'Lee', 'Zoe']);
  assert.strictEqual((await kid.get('/api/chores')).status, 403);          // signed in, but in no household
  assert.strictEqual((await device.get('/api/me')).status, 401);           // device gone
  assert.strictEqual((await owner.post('/api/session/switch', { memberId: ids.kim })).status, 404);
  assert.strictEqual((await owner.post(`/api/members/${ids.kim}/pair`)).status, 404);
  assert.strictEqual((await t.db.query('SELECT 1 FROM member_pins WHERE member_id = $1', [ids.kim])).rowCount, 0);

  const chores = ok(await owner.get('/api/chores')).chores;
  const was = chores.find((c) => c.id === working.id);
  assert.deepStrictEqual([was.status, was.claimed_by, was.claimed_at], ['open', null, null]);
  assert.deepStrictEqual(JSON.parse(was.checklist), [{ t: 'a', d: 0 }]);
  const kept = chores.find((c) => c.id === earned.id);
  assert.strictEqual(kept.status, 'approved');
  assert.strictEqual(kept.claimed_by_name, 'Kim');   // the household's history still names her
  const ledger = ok(await owner.get(`/api/ledger?memberId=${ids.kim}`)).entries;
  assert.ok(ledger.some((e) => e.member_id === ids.kim && e.amount === 300));

  // She can still sign in elsewhere (the account is hers), but has nothing here.
  const state = ok(await kid.get('/api/auth/state'));
  assert.deepStrictEqual([state.signedIn, state.hasHousehold], [true, false]);
});

test('who may remove whom', async () => {
  const ana = ok(await owner.post('/api/members', { name: 'Ana' }), 201).member;
  assert.strictEqual((await second.del(`/api/members/${ids.pat}`)).status, 400);      // the owner
  assert.strictEqual((await owner.del(`/api/members/${ids.pat}`)).status, 400);       // yourself
  assert.strictEqual((await second.del(`/api/members/${ana.id}`)).status, 200);       // a parent removes a kid
  assert.strictEqual((await second.del(`/api/members/${ids.lee}`)).status, 400);
  const third = browser();
  const thirdId = await join(third, owner, 'parent', 'Gus', 'gus@x.test');
  assert.strictEqual((await second.del(`/api/members/${thirdId}`)).status, 403);      // only the owner removes a parent
  ok(await owner.del(`/api/members/${thirdId}`));
  assert.strictEqual((await owner.del(`/api/members/${thirdId}`)).status, 404);
  assert.strictEqual((await owner.del('/api/members/999999')).status, 404);
  assert.strictEqual((await owner.del('/api/members/abc')).status, 404);
  assert.strictEqual((await third.get('/api/me')).status, 403);
});

test('a removed parent’s outstanding links die with them', async () => {
  const gone = browser();
  const goneId = await join(gone, owner, 'parent', 'Hal', 'hal@x.test');
  const link = ok(await gone.post('/api/invites', { role: 'kid' }), 201).url;
  ok(await owner.del(`/api/members/${goneId}`));
  assert.strictEqual((await browser().post('/api/auth/invite', { token: tokenOf(link) })).status, 404);
});

test('removal puts finished and in-progress work back, declines requests, and drops unreviewed self-reports', async () => {
  const kay = browser();
  const kayId = await join(kay, owner, 'kid', 'Kay', 'kay@x.test');
  const proofJob = ok(await owner.post('/api/chores', { title: 'Proof job', rewardType: 'points', rewardAmount: 4, proofRequired: true }), 201).chore;
  ok(await kay.post(`/api/chores/${proofJob.id}/claim`));
  const upload = await t.as(null, 'POST', `/api/chores/${proofJob.id}/proof`, Buffer.from('89504e470d0a1a0a', 'hex'), {
    cookie: (await kay.post('/api/auth/login', { email: 'kay@x.test', password: PASSWORD })).headers.getSetCookie()[0].split(';')[0],
    'content-type': 'image/png', 'x-filename': 'p.png' });
  ok(upload, 201);
  const files = fs.readdirSync(t.mediaDir);
  assert.ok(files.length > 0);
  ok(await kay.post(`/api/chores/${proofJob.id}/done`));
  const selfJob = ok(await kay.post('/api/chores', { selfReported: true, title: 'I did it', rewardType: 'points', rewardAmount: 2 }), 201).chore;
  // give Kay points to ask for a prize
  const earn = ok(await owner.post('/api/chores', { title: 'Earn', rewardType: 'points', rewardAmount: 10 }), 201).chore;
  ok(await kay.post(`/api/chores/${earn.id}/claim`)); ok(await kay.post(`/api/chores/${earn.id}/done`)); ok(await owner.post(`/api/chores/${earn.id}/approve`));
  const wish = ok(await kay.post('/api/redemptions', { points: 5, wish: 'ice cream' }), 201).redemption;

  ok(await owner.del(`/api/members/${kayId}`));
  const chores = ok(await owner.get('/api/chores')).chores;
  assert.strictEqual(chores.find((c) => c.id === proofJob.id).status, 'open');
  assert.ok(!chores.some((c) => c.id === selfJob.id), 'an unreviewed self-report is dropped');
  assert.strictEqual(ok(await owner.get('/api/redemptions')).redemptions.find((r) => r.id === wish.id).status, 'declined');
  assert.strictEqual(fs.readdirSync(t.mediaDir).length, 0, 'proof files are deleted');
  assert.strictEqual(chores.find((c) => c.id === earn.id).status, 'approved');
});

test('streaks of a removed member end', async () => {
  const nia = ok(await owner.post('/api/members', { name: 'Nia' }), 201).member;
  ok(await owner.post('/api/habits', { title: 'Read', memberId: nia.id, targetDays: 5, rewardPoints: 5 }), 201);
  ok(await owner.del(`/api/members/${nia.id}`));
  assert.ok(!ok(await owner.get('/api/habits')).habits.some((h) => h.member_id === nia.id));
});

test('deleting an account: password asked, name erased, records stay, owner must hand over first', async () => {
  const dee = browser();
  const deeId = await join(dee, owner, 'kid', 'Dee', 'dee@x.test');
  const job = ok(await owner.post('/api/chores', { title: 'Dee’s job', rewardType: 'points', rewardAmount: 2, assignTo: deeId }), 201).chore;
  ok(await dee.post(`/api/chores/${job.id}/done`));
  ok(await owner.post(`/api/chores/${job.id}/approve`));

  assert.strictEqual((await dee.post('/api/auth/delete-account', { password: 'not the password' })).status, 403);
  assert.strictEqual((await owner.post('/api/auth/delete-account', { password: PASSWORD })).status, 409);
  ok(await dee.post('/api/auth/delete-account', { password: PASSWORD }));

  assert.strictEqual((await dee.get('/api/me')).status, 401);
  assert.strictEqual((await browser().post('/api/auth/login', { email: 'dee@x.test', password: PASSWORD })).status, 401);
  assert.strictEqual((await t.db.query("SELECT 1 FROM users WHERE email = 'dee@x.test'")).rowCount, 0);
  assert.ok(!(await roster()).includes('Dee'));
  const row = ok(await owner.get('/api/chores')).chores.find((c) => c.id === job.id);
  assert.strictEqual(row.claimed_by_name, 'Former member');
  assert.strictEqual(row.status, 'approved');
  const stored = (await t.db.query('SELECT name, user_id, removed_at FROM memberships WHERE id = $1', [deeId])).rows[0];
  assert.deepStrictEqual([stored.name, stored.user_id, typeof stored.removed_at], ['Former member', null, 'number']);
});

test('ownership moves to another parent with an account, after the password', async () => {
  const kimless = ok(await owner.post('/api/members', { name: 'Profile' }), 201).member;
  ok(await owner.patch(`/api/members/${kimless.id}/role`, { role: 'parent' }));
  const transfer = (who, body) => who.post('/api/household/transfer', body);
  assert.strictEqual((await transfer(second, { memberId: ids.lee, password: PASSWORD })).status, 403);   // not the owner
  assert.strictEqual((await transfer(owner, { memberId: ids.lee, password: 'nope nope nope' })).status, 403);
  assert.strictEqual((await transfer(owner, { memberId: kimless.id, password: PASSWORD })).status, 400); // no account
  assert.strictEqual((await transfer(owner, { memberId: ids.pat, password: PASSWORD })).status, 400);    // yourself
  assert.strictEqual((await transfer(owner, { memberId: 999999, password: PASSWORD })).status, 400);
  ok(await transfer(owner, { memberId: ids.lee, password: PASSWORD }));

  assert.strictEqual(ok(await second.get('/api/me')).household.isOwner, true);
  assert.strictEqual(ok(await owner.get('/api/me')).household.isOwner, false);
  assert.strictEqual(ok(await owner.get('/api/me')).member.role, 'parent');
  assert.strictEqual((await owner.patch('/api/household', { currency: '€' })).status, 403);
  ok(await second.patch('/api/household', { currency: '€' }));
  // The former owner can now leave, and the new one can remove them.
  assert.strictEqual((await second.del(`/api/members/${ids.pat}`)).status, 200);
});

test('deleting a household removes everything, files included, and nobody else’s data', async () => {
  const passwordHash = await require('../src/password').hashPassword(PASSWORD);
  const other = await t.db.transaction((client) => t.db.createHousehold(client,
    { name: 'Elsewhere', ownerEmail: 'zed@x.test', ownerName: 'Zed', passwordHash }));
  const zed = browser();
  ok(await zed.post('/api/auth/login', { email: 'zed@x.test', password: PASSWORD }));
  const theirJob = ok(await zed.post('/api/chores', { title: 'Theirs', rewardType: 'points', rewardAmount: 1 }), 201).chore;

  // Lee owns "The Pats" now; give it a file.
  const job = ok(await second.post('/api/chores', { title: 'With photo', rewardType: 'points', rewardAmount: 1 }), 201).chore;
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const cookie = (await second.post('/api/auth/login', { email: 'lee@x.test', password: PASSWORD })).headers.getSetCookie()[0].split(';')[0];
  ok(await t.as(null, 'POST', `/api/chores/${job.id}/media`, png, { cookie, 'content-type': 'image/png', 'x-filename': 'a.png' }), 201);
  const { token } = ok(await second.post(`/api/chores/${job.id}/share`));
  assert.ok(fs.readdirSync(t.mediaDir).length > 0);

  assert.strictEqual((await owner.del('/api/household', { confirm: 'The Pats', password: PASSWORD })).status, 403); // not the owner
  assert.strictEqual((await second.del('/api/household', { confirm: 'The Pats', password: 'wrong wrong wrong' })).status, 403);
  assert.strictEqual((await second.del('/api/household', { confirm: 'the pats?', password: PASSWORD })).status, 400);
  ok(await second.del('/api/household', { confirm: 'The Pats', password: PASSWORD }));

  assert.strictEqual(fs.readdirSync(t.mediaDir).length, 0);
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 404);
  assert.strictEqual(ok(await second.get('/api/auth/state')).hasHousehold, false);
  for (const table of ['chores', 'chore_media', 'ledger', 'memberships', 'habits', 'redemptions', 'invites', 'pairings', 'member_pins']) {
    const n = (await t.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE household_id = (SELECT id FROM households WHERE name = 'The Pats')`)).rows[0].n;
    assert.strictEqual(n, 0, table);
  }
  assert.strictEqual((await t.db.query("SELECT 1 FROM households WHERE name = 'The Pats'")).rowCount, 0);
  // Elsewhere is untouched.
  assert.strictEqual(ok(await zed.get('/api/chores')).chores.find((c) => c.id === theirJob.id).title, 'Theirs');
  assert.strictEqual(other.householdId > 0, true);
  // Lee's account survives and can start again (closed creation: only if none exists, so not here).
  assert.strictEqual(ok(await second.get('/api/auth/state')).signedIn, true);
});
