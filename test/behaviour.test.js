'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { startApp } = require('./helpers');

let t; // the running app
let pat; // parent (first member)
let kim; // kid
let lee; // second kid

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const refused = (res, status, match) => {
  assert.strictEqual(res.status, status, res.text);
  if (match) assert.match(res.json.error, match);
};
const post = async (extra = {}) => ok(await t.as('pat', 'POST', '/api/chores', {
  title: 'Job', rewardType: 'points', rewardAmount: 10, ...extra,
}), 201).chore;
const act = (who, id, step, body = {}) => t.as(who, 'POST', `/api/chores/${id}/${step}`, body);
const me = async (who) => ok(await t.as(who, 'GET', '/api/me'));
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const upload = (who, id, kind) => t.as(who, 'POST', `/api/chores/${id}/${kind}`, PNG, { 'content-type': 'image/png' });
const files = () => t.mediaFiles();

test.before(async () => {
  t = await startApp();
  pat = (await me('pat')).member;
  kim = (await me('kim')).member;
  lee = (await me('lee')).member;
});
test.after(() => t.stop());

test('roles: first is a parent, later members are kids; kids cannot post', async () => {
  assert.deepStrictEqual([pat.role, kim.role, lee.role], ['parent', 'kid', 'kid']);
  refused(await t.as('kim', 'POST', '/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1 }), 403);
});

test('job validation', async () => {
  const bad = (body, match) => t.as('pat', 'POST', '/api/chores', { title: 'J', rewardType: 'points', rewardAmount: 1, ...body })
    .then((r) => refused(r, 400, match));
  await bad({ title: ' ' }, /Title/);
  await bad({ rewardType: 'gold' }, /rewardType/);
  await bad({ rewardAmount: 0 }, /between/);
  await bad({ assignTo: 999999 }, /No such member/);
  await bad({ limitHours: 2, dueAt: Date.now() + 1e7 }, /not both/);
  await bad({ dueAt: Date.now() - 1000 }, /future/);
  refused(await t.as('pat', 'PATCH', '/api/chores/999999', {}), 404);
});

test('claim, send back, finish and approve with a bigger reward asked', async () => {
  const c = await post({ title: 'Sweep' });
  ok(await act('kim', c.id, 'claim', { note: 'mine' }));
  refused(await act('lee', c.id, 'claim'), 409, /taken/);
  refused(await act('lee', c.id, 'done'), 403);
  ok(await act('kim', c.id, 'done'));
  assert.strictEqual(ok(await act('pat', c.id, 'sendback', { note: 'corners' })).chore.review_note, 'corners');
  const done = ok(await act('kim', c.id, 'done', { requestMore: { amount: 25, reason: 'big room' } })).chore;
  assert.strictEqual(done.requested_reward_amount, 25);
  assert.strictEqual((await me('pat')).pending.chores, 1);
  const before = (await me('kim')).balances.points;
  const approved = ok(await act('pat', c.id, 'approve', { note: 'great' })).chore;
  assert.strictEqual(approved.status, 'approved');
  assert.strictEqual(approved.reward_amount, 25);
  assert.strictEqual(approved.claimed_by_name, kim.name);
  assert.strictEqual(approved.note, 'great');
  assert.strictEqual((await me('kim')).balances.points, before + 25);
  refused(await act('pat', c.id, 'approve'), 409);
  refused(await t.as('pat', 'PATCH', `/api/chores/${c.id}`, { title: 'New' }), 400, /locked/);
});

test('two approvals at once credit the ledger once', async () => {
  const c = await post({ assignTo: lee.id, rewardAmount: 7 });
  const before = (await me('lee')).balances.points;
  const results = await Promise.all([act('pat', c.id, 'approve'), act('pat', c.id, 'approve')]);
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.strictEqual((await me('lee')).balances.points, before + 7);
});

test('assigning skips the board; a self-report starts awaiting review', async () => {
  const a = await post({ assignTo: kim.id });
  assert.deepStrictEqual([a.status, a.claimed_by], ['claimed', kim.id]);
  const s = ok(await t.as('lee', 'POST', '/api/chores', { selfReported: true, title: 'Dishes', rewardType: 'money', rewardAmount: 200 }), 201).chore;
  assert.deepStrictEqual([s.status, s.claimed_by, s.self_reported], ['done', lee.id, 1]);
});

test('checklist and proof must be complete; unclaim resets both', async () => {
  const c = await post({ checklist: ['a', 'b'], proofRequired: true });
  ok(await act('kim', c.id, 'claim'));
  refused(await act('kim', c.id, 'done'), 409, /checklist/);
  ok(await act('kim', c.id, 'checklist/0'));
  ok(await act('kim', c.id, 'checklist/1'));
  refused(await act('lee', c.id, 'checklist/0'), 403);
  refused(await act('kim', c.id, 'checklist/9'), 404);
  refused(await act('kim', c.id, 'done'), 409, /proof/);
  refused(await upload('lee', c.id, 'proof'), 403);
  const { media } = ok(await upload('kim', c.id, 'proof'), 201);
  assert.strictEqual(media.role, 'proof');
  // Editing keeps ticks on unchanged steps.
  const edited = ok(await t.as('pat', 'PATCH', `/api/chores/${c.id}`, { checklist: ['a', 'c'] })).chore;
  assert.deepStrictEqual(JSON.parse(edited.checklist), [{ t: 'a', d: 1 }, { t: 'c', d: 0 }]);
  const count = files().length;
  const back = ok(await act('kim', c.id, 'unclaim')).chore;
  assert.strictEqual(back.status, 'open');
  assert.deepStrictEqual(back.media, []);
  assert.ok(JSON.parse(back.checklist).every((s) => !s.d));
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(files().length, count - 1);
});

test('attachments: limits, viewing, removal, repost copies, delete cleans up', async () => {
  const c = await post();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(ok(await upload('pat', c.id, 'media'), 201).media.id);
  refused(await upload('pat', c.id, 'media'), 400, /Max 4/);
  refused(await t.as('pat', 'POST', `/api/chores/${c.id}/media`, Buffer.from('x'), { 'content-type': 'image/svg+xml' }), 415);
  assert.strictEqual((await t.as('kim', 'GET', `/api/chores/${c.id}/media/${ids[0]}`)).status, 200);
  refused(await t.as('kim', 'DELETE', `/api/chores/${c.id}/media/${ids[0]}`), 403);
  ok(await t.as('pat', 'DELETE', `/api/chores/${c.id}/media/${ids[0]}`));
  ok(await act('kim', c.id, 'claim'));
  ok(await act('pat', c.id, 'approve'));
  const copy = ok(await act('pat', c.id, 'repost'), 201).chore;
  assert.strictEqual(copy.media.length, 3);
  const count = files().length;
  ok(await t.as('pat', 'DELETE', `/api/chores/${copy.id}`));
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(files().length, count - 3);
  refused(await t.as('pat', 'GET', `/api/chores/${copy.id}/media/${copy.media[0].id}`), 404);
});

test('time limits: expiry blocks the kid until a parent extends', async (ctx) => {
  const c = await post({ limitHours: 1 });
  ok(await act('kim', c.id, 'claim'));
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 3600_000 });
  refused(await act('kim', c.id, 'done'), 409, /Time/);
  refused(await act('kim', c.id, 'unclaim'), 403);
  refused(await act('kim', c.id, 'extend', { hours: 2 }), 403);
  ok(await act('pat', c.id, 'extend', { hours: 2 }));
  ok(await act('kim', c.id, 'done'));
});

test('redemptions debit points once and never overdraw', async () => {
  const have = (await me('kim')).balances.points;
  refused(await t.as('kim', 'POST', '/api/redemptions', { points: have + 1 }), 400);
  const { redemption } = ok(await t.as('kim', 'POST', '/api/redemptions', { points: 5, wish: 'ice cream' }), 201);
  refused(await t.as('kim', 'POST', `/api/redemptions/${redemption.id}/approve`), 403);
  assert.strictEqual(ok(await t.as('lee', 'GET', '/api/redemptions')).redemptions.length, 0);
  assert.strictEqual(ok(await t.as('pat', 'GET', '/api/redemptions')).redemptions[0].member_name, kim.name);
  ok(await t.as('pat', 'POST', `/api/redemptions/${redemption.id}/approve`, { note: 'ok' }));
  refused(await t.as('pat', 'POST', `/api/redemptions/${redemption.id}/decline`), 409);
  assert.strictEqual((await me('kim')).balances.points, have - 5);
});

test('cash payouts and the ledger', async () => {
  const c = await post({ rewardType: 'money', rewardAmount: 500, assignTo: kim.id });
  ok(await act('pat', c.id, 'approve'));
  refused(await t.as('pat', 'POST', '/api/payouts', { memberId: kim.id, amountCents: 501 }), 400);
  ok(await t.as('pat', 'POST', '/api/payouts', { memberId: kim.id, amountCents: 200 }), 201);
  const own = ok(await t.as('kim', 'GET', `/api/ledger?memberId=${lee.id}`));
  assert.strictEqual(own.balances.moneyCents, 300); // a kid only ever sees their own
  assert.strictEqual(own.entries.find((e) => e.chore_id === c.id).chore_title, c.title);
  ok(await t.as('pat', 'DELETE', `/api/chores/${c.id}`));
  assert.strictEqual(ok(await t.as('kim', 'GET', '/api/ledger')).balances.moneyCents, 300);
});

test('members: roster, profile and last-parent guard', async () => {
  const { members } = ok(await t.as('kim', 'GET', '/api/members'));
  const row = members.find((m) => m.id === kim.id);
  assert.strictEqual(row.email, 'kim@example.test');
  assert.ok(row.choresDone > 0);
  assert.strictEqual(typeof row.moneyCents, 'number');
  assert.strictEqual(ok(await t.as('kim', 'PATCH', '/api/me', { name: 'Kimmy', avatar: '🦊' })).member.name, 'Kimmy');
  refused(await t.as('pat', 'PATCH', `/api/members/${pat.id}/role`, { role: 'kid' }), 400, /at least one parent/);
  ok(await t.as('pat', 'PATCH', `/api/members/${lee.id}/role`, { role: 'parent' }));
  refused(await t.as('lee', 'PATCH', `/api/members/${pat.id}/role`, { role: 'kid' }), 403, /Only the household owner/);
  refused(await t.as('pat', 'PATCH', `/api/members/${pat.id}/role`, { role: 'kid' }), 400, /at least one parent|owner is always/);
  ok(await t.as('pat', 'PATCH', `/api/members/${lee.id}/role`, { role: 'kid' }));
});

test('streaks: check in, complete, forgive, deny and void', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-03-01T17:00:00Z') });
  const day = 86400_000;
  const habit = ok(await t.as('pat', 'POST', '/api/habits', { title: 'Read', memberId: kim.id, targetDays: 3, rewardPoints: 30 }), 201).habit;
  const h = (who, step, body = {}) => t.as(who, 'POST', `/api/habits/${habit.id}/${step}`, body);
  const current = async () => ok(await t.as('pat', 'GET', '/api/habits')).habits.find((x) => x.id === habit.id);
  const points = (await me('kim')).balances.points;

  refused(await h('lee', 'checkin'), 403);
  ok(await h('kim', 'checkin'));
  refused(await h('kim', 'checkin'), 409, /Already/);
  ctx.mock.timers.tick(2 * day); // one day missed
  refused(await h('kim', 'checkin'), 409, /missed/);
  ok(await h('kim', 'forgiveness'));
  assert.strictEqual((await me('pat')).pending.forgiveness, 1);
  ok(await h('pat', 'forgive'));
  ok(await h('kim', 'checkin'));
  ctx.mock.timers.tick(day);
  assert.strictEqual(ok(await h('kim', 'checkin')).completed, true);
  assert.strictEqual((await me('kim')).balances.points, points + 30);
  assert.strictEqual((await current()).completions, 1);

  ctx.mock.timers.tick(day);
  ok(await h('kim', 'checkin'));
  ctx.mock.timers.tick(2 * day);
  ok(await h('kim', 'forgiveness'));
  assert.strictEqual(ok(await h('pat', 'deny')).habit.streak_count, 0);
  ok(await h('kim', 'checkin'));
  ctx.mock.timers.tick(5 * day);
  assert.strictEqual((await current()).streak_count, 0); // voided
  ok(await t.as('pat', 'DELETE', `/api/habits/${habit.id}`));
});

test('share page shows the job but never proof or names', async () => {
  ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: true }));
  const c = await post({ title: 'Wash car', assignTo: kim.id });
  const posted = ok(await upload('pat', c.id, 'media'), 201).media;
  const proof = ok(await upload('kim', c.id, 'proof'), 201).media;
  const { token } = ok(await act('kim', c.id, 'share'));
  assert.strictEqual(ok(await act('pat', c.id, 'share')).token, token);
  const page = await t.as(null, 'GET', `/share/${token}`);
  assert.match(page.text, /Wash car/);
  assert.ok(!page.text.includes('Kimmy'));
  assert.strictEqual((await t.as(null, 'GET', `/share/media/${token}/${posted.id}`)).status, 200);
  assert.strictEqual((await t.as(null, 'GET', `/share/media/${token}/${proof.id}`)).status, 404);
  assert.strictEqual((await t.as(null, 'GET', '/share/aaaaaaaaaaaaaaaa')).status, 404);
});

test('share links are off by default and the owner switches them', async () => {
  ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: false }));
  const c = await post({ title: 'Mow lawn' });
  const refusedShare = await act('pat', c.id, 'share');
  assert.strictEqual(refusedShare.status, 403);
  assert.strictEqual(refusedShare.json.code, 'sharing_off');

  assert.strictEqual((await t.as('kim', 'PATCH', '/api/household', { shareLinks: true })).status, 403);   // not the owner
  assert.strictEqual((await t.as('pat', 'PATCH', '/api/household', { shareLinks: 'yes' })).status, 400);
  assert.strictEqual(ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: true })).household.shareLinks, true);
  assert.strictEqual(ok(await t.as('kim', 'GET', '/api/me')).household.shareLinks, true);
  const { token } = ok(await act('pat', c.id, 'share'));
  const photo = ok(await upload('pat', c.id, 'media'), 201).media;
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 200);

  // Off: every existing link and its photos stop at once, without deleting anything.
  ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: false }));
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 404);
  assert.strictEqual((await t.as(null, 'GET', `/share/media/${token}/${photo.id}`)).status, 404);
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).headers.get('x-robots-tag'), 'noindex');

  // On again: the same link works again.
  ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: true }));
  assert.strictEqual((await t.as(null, 'GET', `/share/${token}`)).status, 200);
  assert.strictEqual(ok(await act('pat', c.id, 'share')).token, token);
});
