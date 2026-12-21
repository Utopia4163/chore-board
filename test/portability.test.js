'use strict';

// Export a household, import it into a new empty one, and refuse bad archives.

const test = require('node:test');
const assert = require('node:assert');
const yazl = require('yazl');
const yauzl = require('yauzl');
const { startApp } = require('./helpers');
const { hashPassword } = require('../src/password');

let t;
const PASSWORD = 'correct horse battery';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');

test.before(async () => { t = await startApp({ env: { MEDIA_QUOTA_MB: '1' } }); });
test.after(() => t.stop());

function browser() {
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const keep = (res) => {
    for (const line of res.headers.getSetCookie()) {
      const [k, ...v] = line.split(';')[0].split('=');
      if (v.join('=')) jar.set(k, v.join('=')); else jar.delete(k);
    }
  };
  const send = async (method, url, body, headers = {}) => {
    const res = await t.as(null, method, url, body, { ...(cookie() && { cookie: cookie() }), ...headers });
    keep(res);
    return res;
  };
  return {
    get: (u) => send('GET', u), post: (u, b) => send('POST', u, b || {}), patch: (u, b) => send('PATCH', u, b),
    del: (u, b) => send('DELETE', u, b),
    upload: (u, buf, type) => send('POST', u, buf, { 'content-type': type }),
    /** Binary download. */
    async download(u) {
      const res = await fetch(t.base + u, { headers: { cookie: cookie() } });
      return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

const ok = (res, status = 200) => { assert.strictEqual(res.status, status, res.text); return res.json; };
const tokenOf = (url) => url.split('=')[1];

/** { name → Buffer } for every file in a ZIP. */
const unzip = (buf) => new Promise((resolve, reject) => {
  yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
    if (err) return reject(err);
    const files = {};
    zip.on('entry', (e) => zip.openReadStream(e, (err2, s) => {
      if (err2) return reject(err2);
      const chunks = [];
      s.on('data', (c) => chunks.push(c));
      s.on('end', () => { files[e.fileName] = Buffer.concat(chunks); zip.readEntry(); });
    }));
    zip.on('end', () => resolve(files));
    zip.readEntry();
  });
});
const makeZip = (files) => new Promise((resolve) => {
  const zip = new yazl.ZipFile();
  for (const [name, body] of Object.entries(files)) zip.addBuffer(Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), name);
  zip.end();
  const chunks = [];
  zip.outputStream.on('data', (c) => chunks.push(c));
  zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
});

const lee = browser(); // owner of the household being exported
const gus = browser(); // a second parent with an account
let ids = {};
let archive; let exported;

async function newOwner(name, email) {
  const passwordHash = await hashPassword(PASSWORD);
  await t.db.transaction((client) => t.db.createHousehold(client, { name, ownerEmail: email, ownerName: name, passwordHash }));
  const b = browser();
  ok(await b.post('/api/auth/login', { email, password: PASSWORD }));
  return b;
}

test('export holds the household and nothing that signs anyone in', async () => {
  ok(await lee.post('/api/auth/signup', { householdName: 'The Pats', name: 'Lee', email: 'lee@x.test', password: PASSWORD, currency: '€' }), 201);
  ids.lee = ok(await lee.get('/api/me')).member.id;
  const invite = ok(await lee.post('/api/invites', { role: 'parent' }), 201).url;
  ok(await gus.post('/api/auth/invite/accept', { token: tokenOf(invite), name: 'Gus', email: 'gus@x.test', password: PASSWORD }), 201);
  ids.gus = ok(await gus.get('/api/me')).member.id;
  ids.zoe = ok(await lee.post('/api/members', { name: 'Zoe' }), 201).member.id;
  const gone = ok(await lee.post('/api/members', { name: 'Gone' }), 201).member.id;
  ok(await lee.del(`/api/members/${gone}`));
  ok(await lee.patch('/api/household', { shareLinks: true }));

  const mk = async (extra) => ok(await lee.post('/api/chores', { title: 'J', rewardType: 'points', rewardAmount: 5, ...extra }), 201).chore;
  const open = await mk({ title: 'Open with photo', description: 'with a photo', checklist: [{ t: 'one' }, { t: 'two' }] });
  ok(await lee.upload(`/api/chores/${open.id}/media`, PNG, 'image/png'), 201);
  ids.token = ok(await lee.post(`/api/chores/${open.id}/share`)).token;
  const paid = await mk({ title: 'Paid', rewardType: 'money', rewardAmount: 450 });
  ok(await gus.post(`/api/chores/${paid.id}/claim`)); ok(await gus.post(`/api/chores/${paid.id}/done`)); ok(await lee.post(`/api/chores/${paid.id}/approve`));
  const earn = await mk({ title: 'Points', rewardAmount: 20 });
  ok(await gus.post(`/api/chores/${earn.id}/claim`)); ok(await gus.post(`/api/chores/${earn.id}/done`)); ok(await lee.post(`/api/chores/${earn.id}/approve`));
  ok(await gus.post('/api/redemptions', { points: 8, wish: 'ice cream' }), 201);
  const review = await mk({ title: 'Needs review', proofRequired: true });
  ok(await gus.post(`/api/chores/${review.id}/claim`));
  ok(await gus.upload(`/api/chores/${review.id}/proof`, PNG, 'image/png'), 201);
  ok(await gus.post(`/api/chores/${review.id}/done`));
  ok(await lee.post('/api/habits', { title: 'Read', memberId: ids.zoe, targetDays: 5, rewardPoints: 5 }), 201);

  const res = await lee.download('/api/household/export');
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="chore-board-export-\d{4}-\d{2}-\d{2}\.zip"/);
  archive = res.body;
  const files = await unzip(archive);
  exported = JSON.parse(files['export.json']);
  assert.deepStrictEqual([exported.format, exported.version], ['chore-board-export', 1]);
  assert.deepStrictEqual(Object.keys(files).sort(), ['export.json', ...exported.media.map((m) => `media/${m.file}`)].sort());
  assert.strictEqual(exported.media.length, 2);
  assert.strictEqual(exported.chores.length, 4);
  assert.strictEqual(exported.household.currency, '€');
  assert.ok(exported.members.find((m) => m.name === 'Gone').removedAt);
  const raw = files['export.json'].toString();
  for (const secret of ['lee@x.test', 'gus@x.test', ids.token, 'password', 'session', 'share_token', 'identity']) {
    assert.ok(!raw.toLowerCase().includes(secret.toLowerCase()), `export must not contain ${secret}`);
  }
});

test('only the owner exports, and the reminder follows exports', async () => {
  assert.strictEqual((await gus.download('/api/household/export')).status, 403);
  assert.strictEqual((await browser().download('/api/household/export')).status, 401);
  assert.strictEqual(ok(await lee.get('/api/me')).household.exportReminder, false);
  // An old household that was never exported asks for one; "later" quiets it for a week; an export resets it.
  await t.db.query("UPDATE households SET created_at = $1, last_export_at = NULL, export_snooze_until = NULL WHERE name = 'The Pats'", [Date.now() - 40 * 86400000]);
  assert.strictEqual(ok(await lee.get('/api/me')).household.exportReminder, true);
  assert.strictEqual(ok(await gus.get('/api/me')).household.exportReminder, undefined);
  assert.strictEqual((await gus.post('/api/household/export-reminder/snooze')).status, 403);
  ok(await lee.post('/api/household/export-reminder/snooze'));
  assert.strictEqual(ok(await lee.get('/api/me')).household.exportReminder, false);
  await t.db.query("UPDATE households SET export_snooze_until = NULL WHERE name = 'The Pats'");
  assert.strictEqual(ok(await lee.get('/api/me')).household.exportReminder, true);
  assert.strictEqual((await lee.download('/api/household/export')).status, 200);
  assert.strictEqual(ok(await lee.get('/api/me')).household.exportReminder, false);
  const { reminderDue, MONTH_MS } = require('../src/portability'); // after the app has read its settings
  const now = 1e12;
  assert.strictEqual(reminderDue({ created_at: now - MONTH_MS - 1 }, now), true);
  assert.strictEqual(reminderDue({ created_at: now - 1000 }, now), false);
  assert.strictEqual(reminderDue({ created_at: 0, last_export_at: now - 1000 }, now), false);
});

const upload = (who, buf) => who.upload('/api/household/import/upload', buf, 'application/zip');
const preview = (who, id) => who.post('/api/household/import/preview', { id });
const runImport = (who, id, parent) => who.post('/api/household/import', { id, parent });
const tableCounts = async (name) => Object.fromEntries(await Promise.all(['chores', 'chore_media', 'ledger', 'habits', 'redemptions'].map(async (tb) =>
  [tb, Number((await t.db.query(`SELECT COUNT(*) AS n FROM ${tb} WHERE household_id = (SELECT id FROM households WHERE name = $1)`, [name])).rows[0].n)])));

test('import restores a household into a new empty one', async () => {
  const dana = await newOwner('Dana', 'dana@x.test');
  assert.strictEqual(ok(await dana.get('/api/me')).household.canImport, true);
  const { id } = ok(await upload(dana, archive), 201);
  const view = ok(await preview(dana, id));
  assert.deepStrictEqual(view.counts, { members: 3, jobs: 4, photosAndVideos: 2, habits: 1 });
  assert.deepStrictEqual(view.parents.map((p) => p.name).sort(), ['Gus', 'Lee']);
  assert.strictEqual(view.household, 'The Pats');

  assert.strictEqual((await runImport(dana, id, 99999)).status, 400);        // not one of the parents
  assert.strictEqual((await runImport(dana, id, ids.zoe)).status, 400);      // a kid
  ok(await runImport(dana, id, ids.gus));                                    // Dana is "Gus"

  const me = ok(await dana.get('/api/me'));
  assert.strictEqual(me.member.name, 'Dana');                                // keeps her own profile
  assert.deepStrictEqual([me.household.name, me.household.currency, me.household.isOwner, me.household.shareLinks, me.household.canImport],
    ['The Pats', '€', true, false, false]);
  const roster = ok(await dana.get('/api/members')).members;
  assert.deepStrictEqual(roster.map((m) => m.name).sort(), ['Dana', 'Lee', 'Zoe']);
  assert.ok(roster.filter((m) => m.name !== 'Dana').every((m) => !m.email), 'imported people have no sign-in');
  assert.strictEqual(roster.filter((m) => m.is_owner).length, 1);
  assert.strictEqual(roster.find((m) => m.name === 'Lee').role, 'parent');

  const chores = ok(await dana.get('/api/chores')).chores;
  assert.strictEqual(chores.length, 4);
  assert.deepStrictEqual(JSON.parse(chores.find((c) => c.title === 'Open with photo').checklist), [{ t: 'one', d: 0 }, { t: 'two', d: 0 }]);
  const paid = chores.find((c) => c.title === 'Paid');
  assert.strictEqual(paid.status, 'approved');
  assert.strictEqual(paid.claimed_by_name, 'Dana');                          // Gus's history is now hers
  assert.strictEqual(ok(await dana.get('/api/members')).members.find((m) => m.name === 'Dana').moneyCents, 450);
  assert.strictEqual(ok(await dana.get('/api/redemptions')).redemptions.filter((r) => r.status === 'pending').length, 1);
  assert.strictEqual(ok(await dana.get('/api/habits')).habits.length, 1);

  // Photos came across under new names, readable only here, and no share link exists.
  const withPhoto = chores.find((c) => c.title === 'Open with photo');
  const photo = await dana.get(`/api/chores/${withPhoto.id}/media/${withPhoto.media[0].id}`);
  assert.strictEqual(photo.status, 200);
  const stored = (await t.db.query("SELECT filename, household_id FROM chore_media WHERE household_id = (SELECT id FROM households WHERE name = 'The Pats' AND id IN (SELECT household_id FROM memberships WHERE user_id IS NOT NULL AND name = 'Dana'))")).rows;
  assert.strictEqual(stored.length, 2);
  for (const m of stored) assert.ok(t.mediaFiles().includes(`${m.household_id}/${m.filename}`));
  assert.strictEqual((await t.db.query("SELECT 1 FROM chores WHERE share_token IS NOT NULL AND household_id = $1", [stored[0].household_id])).rowCount, 0);

  // A second import is refused: the household is no longer empty. The upload was used up.
  assert.strictEqual((await upload(dana, archive)).status, 409);
  assert.strictEqual((await runImport(dana, id, ids.gus)).status, 409);
});

test('importing is for the owner of an empty household only', async () => {
  assert.strictEqual((await upload(gus, archive)).status, 403);
  assert.strictEqual((await upload(browser(), archive)).status, 401);
  assert.strictEqual((await upload(lee, archive)).status, 409);              // has data
});

test('a bad archive is refused and stores nothing', async () => {
  const erin = await newOwner('Erin', 'erin@x.test');
  const base = () => JSON.parse(JSON.stringify(exported));
  const refuse = async (buf, status, pattern) => {
    const up = await upload(erin, buf);
    if (up.status !== 201) { assert.strictEqual(up.status, status, up.text); return; }
    const res = await preview(erin, up.json.id);
    assert.strictEqual(res.status, status, res.text);
    assert.match(res.json.error, pattern);
  };
  await refuse(Buffer.from('this is not a zip file at all'), 400, /not a Chore Board export|ZIP/);
  await refuse(await makeZip({ 'readme.txt': 'hi' }), 400, /Unexpected file|no export\.json/);
  await refuse(await makeZip({ 'export.json': Buffer.from('not json') }), 400, /JSON/);
  await refuse(await makeZip({ 'export.json': { ...base(), version: 2 } }), 400, /version 2/);
  await refuse(await makeZip({ 'export.json': { ...base(), format: 'other' } }), 400, /not a Chore Board export/);
  await refuse(await makeZip({ 'export.json': base(), 'media/evil.exe': Buffer.from('MZ') }), 400, /Unexpected file/);
  await refuse(await makeZip({ 'export.json': base(), 'media/sub/a.png': PNG }), 400, /Unexpected file/);
  await refuse(await makeZip({ 'export.json': base() }), 400, /not in the archive/);                      // files missing
  const dangling = base(); dangling.chores[0].created_by = 99999;
  await refuse(await makeZip({ 'export.json': dangling }), 400, /member who is not in it/);
  const badStatus = base(); badStatus.chores[0].status = 'bogus';
  await refuse(await makeZip({ 'export.json': badStatus }), 400, /unknown value/);
  const huge = base(); huge.ledger[0] = { member: huge.members[0].ref, kind: 'money', amount: 2 ** 40, note: '', createdAt: 1 };
  const media = Object.fromEntries(Object.entries(await unzip(archive)).filter(([k]) => k.startsWith('media/')));
  await refuse(await makeZip({ 'export.json': huge, ...media }), 400, /out of range/);

  // Files are checked by content, not name; a bad one leaves nothing behind.
  const files = await unzip(archive);
  const disguised = { ...files, [Object.keys(files).find((k) => k.endsWith('.png'))]: Buffer.from('<?php echo 1; ?>') };
  const up = ok(await upload(erin, await makeZip(disguised)), 201);
  ok(await preview(erin, up.id));
  const res = await runImport(erin, up.id, ids.lee);
  assert.strictEqual(res.status, 400);
  assert.match(res.json.error, /not the photo or video/);
  assert.deepStrictEqual(await tableCounts('Erin'), { chores: 0, chore_media: 0, ledger: 0, habits: 0, redemptions: 0 });
  const erinHousehold = (await t.db.query("SELECT id FROM households WHERE name = 'Erin'")).rows[0].id;
  assert.strictEqual(t.mediaFiles().filter((k) => k.startsWith(`${erinHousehold}/`)).length, 0);

  // Photos and videos must fit the household's space (1 MB here); the download size is capped too.
  const big = { ...files, [Object.keys(files).find((k) => k.endsWith('.png'))]: Buffer.concat([PNG, Buffer.alloc(1.2 * 1024 * 1024)]) };
  await refuse(await makeZip(big), 413, /keeps 1 MB/);
  assert.strictEqual((await upload(erin, Buffer.alloc(23 * 1024 * 1024))).status, 413);
});
