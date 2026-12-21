/**
 * Fill a DEVELOPMENT database with a sample household: two parents, two kids,
 * jobs in every state, a streak and some money history.
 *
 *   DATABASE_URL=postgres://… node scripts/seed.js
 *
 * Refuses to run when NODE_ENV=production or the database already has households.
 * Sign in as ana@example.test / password "correct horse battery" (a parent) or
 * theo@example.test (a kid), or any of the others.
 */

'use strict';

require('../src/config');
const { query, close, inHousehold, migrate } = require('../src/db');
const accounts = require('../src/accounts');

const PASSWORD = 'correct horse battery';

(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('This script is for development only.');
  await migrate();
  if ((await query('SELECT count(*)::int AS n FROM households')).rows[0].n) {
    throw new Error('This database already has households. Use an empty one.');
  }
  process.env.HOUSEHOLD_CREATION = 'open';
  const ana = await accounts.signUp({ householdName: 'The Sample Family', name: 'Ana', email: 'ana@example.test', password: PASSWORD, currency: '$' });
  const householdId = (await query('SELECT household_id FROM memberships WHERE user_id = $1', [ana])).rows[0].household_id;

  const join = async (name, email, role, actor) => {
    const invite = await accounts.createInvite(householdId, actor, role);
    await accounts.acceptInvite({ token: invite.url.split('=')[1], name, email, password: PASSWORD });
  };
  const owner = (await inHousehold(householdId, {}, (db) => db.listMembers())).find((m) => m.name === 'Ana');
  await join('Ben', 'ben@example.test', 'parent', owner);
  await join('Theo', 'theo@example.test', 'kid', owner);
  await join('Maya', 'maya@example.test', 'kid', owner);

  await inHousehold(householdId, {}, async (db) => {
    const members = await db.listMembers();
    const by = (n) => members.find((m) => m.name === n).id;
    const post = (job, extra = {}) => db.createChore({ createdBy: by('Ana'), ...job, ...extra });
    await post({ title: 'Mow the lawn', description: 'Front and back.', rewardType: 'money', rewardAmount: 1500, needsSupervision: true });
    await post({ title: 'Clean your room', description: 'Floor clear.', rewardType: 'points', rewardAmount: 20, proofRequired: true });
    await post({ title: 'Sort the recycling', description: '', rewardType: 'points', rewardAmount: 10 }, { assignTo: by('Theo') });
    const done = await post({ title: 'Wash the car', description: '', rewardType: 'money', rewardAmount: 800 }, { assignTo: by('Maya') });
    await db.setChoreStatus(done.id, { status: 'done', done_at: Date.now() });
    const paid = await post({ title: 'Walk the dog', description: '', rewardType: 'points', rewardAmount: 15 }, { assignTo: by('Theo') });
    await db.setChoreStatus(paid.id, { status: 'done', done_at: Date.now() });
    await db.approveChore(paid.id, by('Ana'));
    await db.createHabit({ title: 'Read for 20 minutes', memberId: by('Maya'), targetDays: 7, rewardPoints: 50, createdBy: by('Ana') });
  });

  console.log('Sample household ready. Sign in as ana@example.test (parent) or theo@example.test (kid); password:', PASSWORD);
})()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(close);
