'use strict';

// Two households on one server: nothing in one may be read or changed from the other.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
let a; // { member, chore, media, habit, redemption }
let b;
let bHousehold;
let aHousehold;

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

async function fill(who) {
  const member = ok(await t.as(who, 'GET', '/api/me')).member;
  const chore = ok(await t.as(who, 'POST', '/api/chores', { title: `${who} job`, rewardType: 'points', rewardAmount: 50, assignTo: member.id }), 201).chore;
  const media = ok(await t.as(who, 'POST', `/api/chores/${chore.id}/media`, PNG, { 'content-type': 'image/png' }), 201).media;
  ok(await t.as(who, 'POST', `/api/chores/${chore.id}/approve`, {}));
  const redemption = ok(await t.as(who, 'POST', '/api/redemptions', { points: 5 }), 201).redemption;
  const habit = ok(await t.as(who, 'POST', '/api/habits', { title: `${who} habit`, memberId: member.id, targetDays: 3, rewardPoints: 1 }), 201).habit;
  const open = ok(await t.as(who, 'POST', '/api/chores', { title: `${who} open`, rewardType: 'money', rewardAmount: 100 }), 201).chore;
  return { member, chore, media, redemption, habit, open };
}

test.before(async () => {
  t = await startApp();
  a = await fill('alice'); // first person: owns the first household
  const made = await t.db.transaction((client) =>
    t.db.createHousehold(client, { name: 'Second', ownerEmail: 'bob@example.test', ownerName: 'Bob' }));
  bHousehold = made.householdId;
  aHousehold = (await t.db.findMembership('alice@example.test')).household_id;
  b = await fill('bob');
});
test.after(() => t.stop());

test('lists show only your own household', async () => {
  const lists = [
    ['/api/chores', 'chores', (x) => x.title, /^bob /],
    ['/api/habits', 'habits', (x) => x.title, /^bob /],
    ['/api/members', 'members', (x) => x.email, /^bob@/],
    ['/api/redemptions', 'redemptions', (x) => x.member_name, /^Bob$/],
  ];
  for (const [url, key, field, mine] of lists) {
    const rows = ok(await t.as('bob', 'GET', url))[key];
    assert.ok(rows.length > 0, url);
    for (const row of rows) assert.match(field(row), mine, url);
  }
  const ledger = ok(await t.as('bob', 'GET', `/api/ledger?memberId=${a.member.id}`));
  assert.deepStrictEqual(ledger.entries, []);
  assert.deepStrictEqual(ledger.balances, { moneyCents: 0, points: 0 });
});

test("another household's ids are simply not found", async () => {
  const chore = `/api/chores/${a.chore.id}`;
  const attempts = [
    ['PATCH', chore, { title: 'taken' }],
    ['DELETE', chore],
    ['POST', `${chore}/share`],
    ['POST', `/api/chores/${a.open.id}/claim`],
    ['POST', `${chore}/repost`],
    ['GET', `${chore}/media/${a.media.id}`],
    ['DELETE', `${chore}/media/${a.media.id}`],
    ['GET', `/api/chores/${b.chore.id}/media/${a.media.id}`],
    ['PATCH', `/api/habits/${a.habit.id}`, { title: 'taken' }],
    ['DELETE', `/api/habits/${a.habit.id}`],
    ['POST', `/api/redemptions/${a.redemption.id}/approve`],
    ['PATCH', `/api/members/${a.member.id}/role`, { role: 'kid' }],
    ['POST', '/api/payouts', { memberId: a.member.id, amountCents: 1 }],
  ];
  for (const [method, url, body] of attempts) {
    const res = await t.as('bob', method, url, body);
    assert.strictEqual(res.status, 404, `${method} ${url}: ${res.status} ${res.text}`);
  }
});

test("another household's members cannot be named in your own records", async () => {
  const job = await t.as('bob', 'POST', '/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1, assignTo: a.member.id });
  assert.strictEqual(job.status, 400, job.text);
  const habit = await t.as('bob', 'POST', '/api/habits', { title: 'x', memberId: a.member.id, targetDays: 3, rewardPoints: 1 });
  assert.strictEqual(habit.status, 400, habit.text);
});

test('row-level security holds even for a query that forgets to filter', async () => {
  for (const table of ['households', 'memberships', 'chores', 'chore_media', 'ledger', 'redemptions', 'habits']) {
    const column = table === 'households' ? 'id' : 'household_id';
    const rows = await t.db.inHousehold(bHousehold, {}, async (_store, client) =>
      (await client.query(`SELECT ${column} AS h FROM ${table}`)).rows);
    assert.ok(rows.length > 0, table);
    assert.ok(rows.every((r) => r.h === bHousehold), table);
  }
  const emails = await t.db.inHousehold(bHousehold, {}, async (_store, client) =>
    (await client.query('SELECT email FROM users')).rows.map((r) => r.email));
  assert.deepStrictEqual(emails, ['bob@example.test']);
});

test('the database refuses writes into, or pointing at, another household', async () => {
  const asBob = (sql, params) => t.db.inHousehold(bHousehold, {}, (_store, client) => client.query(sql, params));
  await assert.rejects(
    asBob("INSERT INTO ledger (household_id, member_id, kind, amount, created_at) VALUES ($1, $2, 'points', 1, 0)", [aHousehold, a.member.id]),
    /row-level security/);
  await assert.rejects(
    asBob("INSERT INTO ledger (household_id, member_id, kind, amount, created_at) VALUES ($1, $2, 'points', 1, 0)", [bHousehold, a.member.id]),
    /foreign key/);
  assert.strictEqual((await asBob("UPDATE chores SET title = 'taken' WHERE id = $1", [a.chore.id])).rowCount, 0);
  assert.strictEqual((await asBob('DELETE FROM chores WHERE id = $1', [a.open.id])).rowCount, 0);
});

test('with no household set, the application role sees nothing', async () => {
  const count = await t.db.transaction(async (client) => {
    await client.query('SET LOCAL ROLE chore_app');
    return (await client.query('SELECT COUNT(*) AS n FROM chores')).rows[0].n;
  });
  assert.strictEqual(count, 0);
});

test('a share link reads only its own household', async () => {
  const { token } = ok(await t.as('alice', 'POST', `/api/chores/${a.open.id}/share`));
  const page = await t.as(null, 'GET', `/share/${token}`);
  assert.match(page.text, /alice open/);
  assert.strictEqual((await t.as(null, 'GET', `/share/media/${token}/${b.media.id}`)).status, 404);
});

test('a failed request leaves nothing behind', async () => {
  const before = ok(await t.as('alice', 'GET', '/api/chores')).chores.length;
  await assert.rejects(t.db.inHousehold(aHousehold, { lock: true }, async (store) => {
    await store.createChore({ title: 'half', description: '', rewardType: 'points', rewardAmount: 1, createdBy: a.member.id });
    throw new Error('boom');
  }), /boom/);
  assert.strictEqual(ok(await t.as('alice', 'GET', '/api/chores')).chores.length, before);
});

test('parallel first requests from a new person create one member', async () => {
  const results = await Promise.all(Array.from({ length: 6 }, () => t.as('cara', 'GET', '/api/me')));
  assert.deepStrictEqual(new Set(results.map((r) => ok(r).member.id)).size, 1);
});
