'use strict';

// Per-household currency symbol and time zone.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
let pat; // owner
let kim;

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const household = async (who) => ok(await t.as(who, 'GET', '/api/me')).household;
const set = (who, body) => t.as(who, 'PATCH', '/api/household', body);

test.before(async () => {
  t = await startApp();
  pat = ok(await t.as('pat', 'GET', '/api/me')).member;
  kim = ok(await t.as('kim', 'GET', '/api/me')).member;
});
test.after(() => t.stop());

test('a new household uses $ and has no time zone chosen', async () => {
  assert.deepStrictEqual(await household('pat'), { name: 'My household', currency: '$', timeZone: null, shareLinks: false, exportReminder: false, canImport: false, isOwner: true, starterJobs: true });
  assert.strictEqual((await household('kim')).isOwner, false);
});

test('only the owner can change settings, even among parents', async () => {
  assert.strictEqual((await set('kim', { currency: '€' })).status, 403);
  ok(await t.as('pat', 'PATCH', `/api/members/${kim.id}/role`, { role: 'parent' }));
  assert.strictEqual((await set('kim', { currency: '€' })).status, 403);
  ok(await t.as('pat', 'PATCH', `/api/members/${kim.id}/role`, { role: 'kid' }));
});

test('settings are validated', async () => {
  for (const currency of ['', '   ', '<b>', '"', 'toolong', 7]) {
    assert.strictEqual((await set('pat', { currency })).status, 400, JSON.stringify(currency));
  }
  for (const timeZone of ['', 'Mars/Base', '+05:00', 5]) {
    assert.strictEqual((await set('pat', { timeZone })).status, 400, JSON.stringify(timeZone));
  }
  assert.strictEqual((await household('pat')).currency, '$');
});

test('the currency symbol reaches the app and the share page', async () => {
  assert.deepStrictEqual(ok(await set('pat', { currency: ' CHF ' })).household, { currency: 'CHF', timeZone: null, shareLinks: false });
  assert.strictEqual((await household('kim')).currency, 'CHF');
  const { chore } = ok(await t.as('pat', 'POST', '/api/chores', { title: 'Mow', rewardType: 'money', rewardAmount: 250 }), 201);
  ok(await set('pat', { shareLinks: true }));
  const { token } = ok(await t.as('pat', 'POST', `/api/chores/${chore.id}/share`));
  assert.match((await t.as(null, 'GET', `/share/${token}`)).text, /CHF2\.50/);
});

test('one household changing settings does not touch another', async () => {
  const made = await t.db.transaction((client) => t.db.createHousehold(client,
    { name: 'Other', ownerEmail: 'bob@example.test', ownerName: 'Bob', currency: '₹', timeZone: 'Asia/Kolkata' }));
  assert.deepStrictEqual(await household('bob'), { name: 'Other', currency: '₹', timeZone: 'Asia/Kolkata', shareLinks: false, exportReminder: false, canImport: true, isOwner: true, starterJobs: true });
  ok(await set('bob', { currency: '£' }));
  assert.strictEqual((await household('pat')).currency, 'CHF');
  const first = (await t.membership('pat')).household_id;
  const changed = await t.db.inHousehold(made.householdId, {}, async (_store, client) =>
    (await client.query("UPDATE households SET currency = 'x' WHERE id = $1", [first])).rowCount);
  assert.strictEqual(changed, 0);
});

test('a streak day ends at midnight in the household time zone', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-03-01T23:00:00Z') });
  ok(await set('pat', { timeZone: 'America/Chicago' })); // 17:00 on 1 March
  const { habit } = ok(await t.as('pat', 'POST', '/api/habits', { title: 'Read', memberId: kim.id, targetDays: 5, rewardPoints: 5 }), 201);
  const checkin = () => t.as('kim', 'POST', `/api/habits/${habit.id}/checkin`);
  ok(await checkin());

  ctx.mock.timers.tick(2 * 3600_000); // 2 March in UTC, still 1 March in Chicago
  assert.strictEqual((await checkin()).status, 409);
  ok(await set('pat', { timeZone: 'UTC' }));
  assert.strictEqual(ok(await checkin()).habit.streak_count, 2);

  // Moving west puts the last check-in "tomorrow": no second go on the same day.
  ok(await set('pat', { timeZone: 'America/Chicago' }));
  assert.strictEqual((await checkin()).status, 409);
});
