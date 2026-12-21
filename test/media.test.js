'use strict';

// Media storage: per-household layout, reads, ranges, quota, repost copies, household cap.
// Runs on whichever driver TEST_MEDIA_DRIVER selects (disk by default, `s3` = fake S3 server).

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');
const { hashPassword } = require('../src/password');

let t;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
const BIG = Buffer.alloc(200 * 1024, 7); // 200 KB "photo"

test.before(async () => { t = await startApp({ env: { MEDIA_QUOTA_MB: '1' } }); });
test.after(() => t.stop());

const ok = (res, status = 200) => { assert.strictEqual(res.status, status, res.text); return res.json; };
const upload = (who, url, body = PNG) => t.as(who, 'POST', url, body, { 'content-type': 'image/png' });
const job = async (who, extra = {}) => ok(await t.as(who, 'POST', '/api/chores', { title: 'J', rewardType: 'points', rewardAmount: 1, ...extra }), 201).chore;

test('files live under their household and are read back, with ranges', async () => {
  const c = await job('pat');
  const media = ok(await upload('pat', `/api/chores/${c.id}/media`), 201).media;
  const { household_id } = await t.membership('pat');
  assert.ok(t.mediaFiles().includes(`${household_id}/${media.filename}`), t.mediaFiles().join());

  const res = await t.as('pat', 'GET', `/api/chores/${c.id}/media/${media.id}`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'image/png');
  assert.strictEqual(res.headers.get('accept-ranges'), 'bytes');

  const part = await t.as('pat', 'GET', `/api/chores/${c.id}/media/${media.id}`, undefined, { range: 'bytes=0-7' });
  assert.strictEqual(part.status, 206);
  assert.strictEqual(part.headers.get('content-range'), `bytes 0-7/${PNG.length}`);
  assert.strictEqual(part.text.length, 8);
  const tail = await t.as('pat', 'GET', `/api/chores/${c.id}/media/${media.id}`, undefined, { range: 'bytes=-4' });
  assert.strictEqual(tail.headers.get('content-range'), `bytes ${PNG.length - 4}-${PNG.length - 1}/${PNG.length}`);
  const bad = await t.as('pat', 'GET', `/api/chores/${c.id}/media/${media.id}`, undefined, { range: 'bytes=9999-' });
  assert.strictEqual(bad.status, 416);

  assert.strictEqual((await t.as(null, 'GET', `/api/chores/${c.id}/media/${media.id}`)).status, 401);
});

test('another household cannot read it, even knowing the ids', async () => {
  const c = await job('pat');
  const media = ok(await upload('pat', `/api/chores/${c.id}/media`), 201).media;
  const passwordHash = await hashPassword('correct horse battery');
  await t.db.transaction((client) => t.db.createHousehold(client, { name: 'Other', ownerEmail: 'zed@x.test', ownerName: 'Zed', passwordHash }));
  const login = await t.as(null, 'POST', '/api/auth/login', { email: 'zed@x.test', password: 'correct horse battery' });
  assert.strictEqual(login.status, 200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.strictEqual((await t.as(null, 'GET', `/api/chores/${c.id}/media/${media.id}`, undefined, { cookie })).status, 404);
});

test('a shared job serves its photo by token, never proof', async () => {
  const c = await job('pat', { proofRequired: true });
  const post = ok(await upload('pat', `/api/chores/${c.id}/media`), 201).media;
  ok(await t.as('pat', 'PATCH', '/api/household', { shareLinks: true }));
  const { token } = ok(await t.as('pat', 'POST', `/api/chores/${c.id}/share`));
  const res = await t.as(null, 'GET', `/share/media/${token}/${post.id}`, undefined, { range: 'bytes=0-3' });
  assert.strictEqual(res.status, 206);
  assert.match(res.headers.get('x-robots-tag'), /noindex/);
});

test('a household has a quota for photos and videos', async () => {
  const { household_id } = await t.membership('pat');
  const used = Number((await t.db.query('SELECT COALESCE(SUM(size),0) AS n FROM chore_media WHERE household_id = $1', [household_id])).rows[0].n);
  const c = await job('pat');
  const room = Math.floor((1024 * 1024 - used) / BIG.length);
  for (let i = 0; i < Math.min(room, 3); i++) {
    const d = await job('pat');
    ok(await upload('pat', `/api/chores/${d.id}/media`, BIG), 201);
  }
  // Fill what is left with one more file, then one over the line.
  const filler = await job('pat');
  const left = 1024 * 1024 - Number((await t.db.query('SELECT SUM(size) AS n FROM chore_media WHERE household_id = $1', [household_id])).rows[0].n);
  if (left > 0) ok(await upload('pat', `/api/chores/${filler.id}/media`, Buffer.alloc(left, 1)), 201);
  const over = await upload('pat', `/api/chores/${c.id}/media`);
  assert.strictEqual(over.status, 413);
  assert.strictEqual(over.json.code, 'quota');
  // Deleting something makes room again.
  const first = (await t.db.query('SELECT id, chore_id FROM chore_media WHERE household_id = $1 ORDER BY id LIMIT 1', [household_id])).rows[0];
  ok(await t.as('pat', 'DELETE', `/api/chores/${first.chore_id}/media/${first.id}`));
  ok(await upload('pat', `/api/chores/${c.id}/media`), 201);
});

test('reposting copies the files', async () => {
  // Free the space first: drop every job but keep the household.
  const { household_id } = await t.membership('pat');
  for (const { id } of (await t.db.query('SELECT id FROM chores WHERE household_id = $1', [household_id])).rows) {
    await t.as('pat', 'DELETE', `/api/chores/${id}`);
  }
  assert.strictEqual(t.mediaFiles().filter((k) => k.startsWith(`${household_id}/`)).length, 0);
  const c = await job('pat');
  ok(await upload('pat', `/api/chores/${c.id}/media`), 201);
  await t.as('pat', 'POST', `/api/chores/${c.id}/claim`);
  await t.as('pat', 'POST', `/api/chores/${c.id}/done`);
  ok(await t.as('pat', 'POST', `/api/chores/${c.id}/approve`));
  const copy = ok(await t.as('pat', 'POST', `/api/chores/${c.id}/repost`), 201).chore;
  assert.strictEqual(copy.media.length, 1);
  assert.strictEqual(t.mediaFiles().filter((k) => k.startsWith(`${household_id}/`)).length, 2);
  const res = await t.as('pat', 'GET', `/api/chores/${copy.id}/media/${copy.media[0].id}`);
  assert.strictEqual(res.status, 200);
});

test('the household cap stops new households, but not existing ones', async () => {
  process.env.MAX_HOUSEHOLDS = '1';
  try {
    const { canCreateHousehold } = require('../src/accounts');
    process.env.HOUSEHOLD_CREATION = 'open';
    assert.strictEqual(await canCreateHousehold('oidc'), false);
    process.env.MAX_HOUSEHOLDS = '0';
    assert.strictEqual(await canCreateHousehold('oidc'), true);
    process.env.MAX_HOUSEHOLDS = '100';
    assert.strictEqual(await canCreateHousehold('oidc'), true);
  } finally { delete process.env.MAX_HOUSEHOLDS; delete process.env.HOUSEHOLD_CREATION; }
});

test('unusable storage settings are caught at start-up', () => {
  const { mediaProblem } = require('../src/config');
  const keep = { ...process.env };
  try {
    process.env.MEDIA_DRIVER = 's3';
    for (const k of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_ENDPOINT']) delete process.env[k];
    assert.match(mediaProblem(), /S3_BUCKET/);
    Object.assign(process.env, { S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', S3_ENDPOINT: 'nonsense' });
    assert.match(mediaProblem(), /web address/);
    process.env.S3_ENDPOINT = 'https://x.example.test';
    assert.strictEqual(mediaProblem(), null);
  } finally { process.env = keep; }
});
