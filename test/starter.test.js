'use strict';

// Starter jobs are offered, never added on their own, and only to an empty board.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(() => t.stop());

test('a parent can add starter jobs once; a kid cannot; import stays possible until then', async () => {
  let me = (await t.as('pat', 'GET', '/api/me')).json;
  assert.strictEqual(me.household.starterJobs, true);
  assert.strictEqual(me.household.canImport, true);

  assert.strictEqual((await t.as('kim', 'POST', '/api/household/starter-jobs')).status, 403);
  const added = await t.as('pat', 'POST', '/api/household/starter-jobs');
  assert.strictEqual(added.status, 201);
  assert.ok(added.json.added >= 5);

  const chores = (await t.as('pat', 'GET', '/api/chores')).json.chores;
  assert.strictEqual(chores.length, added.json.added);
  assert.ok(chores.every((c) => c.status === 'open'));
  assert.ok(chores.some((c) => c.reward_type === 'money' && c.needs_supervision));

  me = (await t.as('pat', 'GET', '/api/me')).json;
  assert.strictEqual(me.household.starterJobs, false);
  assert.strictEqual(me.household.canImport, false);
  assert.strictEqual((await t.as('pat', 'POST', '/api/household/starter-jobs')).status, 409);
});
