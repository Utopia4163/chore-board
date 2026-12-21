'use strict';

// Kid profiles, profile links, paired devices, PINs and kid mode.

const test = require('node:test');
const assert = require('node:assert');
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
    get: (u) => send('GET', u),
    post: (u, b) => send('POST', u, b || {}),
    put: (u, b) => send('PUT', u, b),
    del: (u) => send('DELETE', u),
    patch: (u, b) => send('PATCH', u, b),
  };
}

const ok = (res, status = 200) => {
  assert.strictEqual(res.status, status, res.text);
  return res.json;
};
const tokenOf = (url) => url.split('=')[1];

const owner = browser();
const other = browser(); // a second parent
let kim; // profile, paired and linked below
let zoe; // profile that stays account-less
let ownerId;

test.before(async () => {
  t = await startApp();
  ok(await owner.post('/api/auth/signup', { name: 'Pat', email: 'pat@x.test', password: PASSWORD }), 201);
  const { url } = ok(await owner.post('/api/invites', { role: 'parent' }), 201);
  ok(await other.post('/api/auth/invite/accept', { token: tokenOf(url), name: 'Lee', email: 'lee@x.test', password: PASSWORD }), 201);
  ownerId = ok(await owner.get('/api/me')).member.id;
  kim = ok(await owner.post('/api/members', { name: 'Kim', avatar: '🦊' }), 201).member;
  zoe = ok(await owner.post('/api/members', { name: 'Zoe' }), 201).member;
});
test.after(() => t.stop());

test('parents add kids who have no account', async () => {
  assert.deepStrictEqual([kim.name, kim.avatar, kim.role, kim.has_password, kim.has_pin], ['Kim', '🦊', 'kid', null, false]);
  assert.strictEqual((await owner.post('/api/members', { name: '' })).status, 400);
  assert.strictEqual((await owner.post('/api/members', { name: 'x', avatar: 'abc' })).status, 400);
  const kid = browser();
  assert.strictEqual((await t.as('mia', 'POST', '/api/members', { name: 'Eve' })).status, 403);
  assert.strictEqual((await kid.post('/api/members', { name: 'Eve' })).status, 401);
});

test('a profile link attaches a new account to the profile and its history', async () => {
  // History first: a job Kim finished.
  const { chore } = ok(await owner.post('/api/chores', { title: 'Dishes', rewardType: 'points', rewardAmount: 5, assignTo: kim.id }), 201);

  const { url } = ok(await owner.post(`/api/members/${kim.id}/invite`), 201);
  const token = tokenOf(url);
  assert.deepStrictEqual(ok(await browser().post('/api/auth/invite', { token })),
    { household: 'My household', role: 'kid', profile: 'Kim' });
  const kimBrowser = browser();
  ok(await kimBrowser.post('/api/auth/invite/accept', { token, name: 'ignored', email: 'kim@x.test', password: PASSWORD }), 201);
  const me = ok(await kimBrowser.get('/api/me')).member;
  assert.deepStrictEqual([me.id, me.name, me.email, me.avatar], [kim.id, 'Kim', 'kim@x.test', '🦊']);
  assert.strictEqual(ok(await kimBrowser.get('/api/chores')).chores.find((c) => c.id === chore.id).claimed_by, kim.id);

  assert.strictEqual((await browser().post('/api/auth/invite', { token })).status, 404);
  assert.strictEqual((await owner.post(`/api/members/${kim.id}/invite`)).status, 409);
  assert.strictEqual((await owner.post('/api/members/999999/invite')).status, 404);
});

test('a newer profile link replaces the older one, and parents need the owner', async () => {
  const first = ok(await owner.post(`/api/members/${zoe.id}/invite`), 201).url;
  const second = ok(await owner.post(`/api/members/${zoe.id}/invite`), 201).url;
  assert.strictEqual((await browser().post('/api/auth/invite', { token: tokenOf(first) })).status, 404);
  ok(await browser().post('/api/auth/invite', { token: tokenOf(second) }));
  assert.strictEqual((await other.post(`/api/members/${zoe.id}/invite`)).status, 201); // a parent may invite a kid
  const profileParent = ok(await owner.post('/api/members', { name: 'Gran' }), 201).member;
  ok(await owner.patch(`/api/members/${profileParent.id}/role`, { role: 'parent' }));
  assert.strictEqual((await other.post(`/api/members/${profileParent.id}/invite`)).status, 403);
});

test('a parent pairs a kid’s device with a single-use, 15-minute link', async (ctx) => {
  const made = ok(await owner.post(`/api/members/${zoe.id}/pair`), 201);
  assert.match(made.url, /^https:\/\/chores\.example\.test\/#pair=[\w-]{43}$/);
  assert.match(made.qr, /^<svg /);
  assert.ok(made.expiresAt - Date.now() <= 15 * 60_000);
  const token = tokenOf(made.url);
  assert.deepStrictEqual(ok(await browser().post('/api/auth/pair', { token })), { name: 'Zoe', household: 'My household' });

  const tablet = browser();
  const res = await tablet.post('/api/auth/pair/accept', { token, label: 'Zoe’s tablet' });
  ok(res, 201);
  assert.match(res.headers.get('set-cookie'), /Max-Age=34560000/);
  const me = ok(await tablet.get('/api/me'));
  assert.deepStrictEqual([me.member.id, me.member.role, me.session], [zoe.id, 'kid', { kind: 'device', acting: false }]);
  assert.strictEqual((await browser().post('/api/auth/pair/accept', { token })).status, 404); // single use

  const late = ok(await owner.post(`/api/members/${zoe.id}/pair`), 201);
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 16 * 60_000 });
  assert.strictEqual((await browser().post('/api/auth/pair', { token: tokenOf(late.url) })).status, 404);
});

test('a device is a kid: nothing a parent does, and no account actions', async () => {
  const tablet = browser();
  ok(await tablet.post('/api/auth/pair/accept', { token: tokenOf(ok(await owner.post(`/api/members/${zoe.id}/pair`), 201).url) }), 201);
  for (const [method, url, body] of [
    ['post', '/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1 }],
    ['post', '/api/invites', { role: 'kid' }],
    ['post', `/api/members/${kim.id}/pair`],
    ['post', '/api/members', { name: 'x' }],
    ['get', '/api/devices'],
    ['patch', '/api/household', { currency: '€' }],
    ['post', '/api/auth/logout'],
    ['post', '/api/auth/password', { password: PASSWORD }],
    ['put', '/api/me/pin', { pin: '1234' }],
  ]) {
    const res = await tablet[method](url, body);
    assert.ok([401, 403].includes(res.status), `${method} ${url} gave ${res.status}`);
  }
  const roster = ok(await tablet.get('/api/members')).members;
  assert.ok(roster.every((m) => m.id === zoe.id || m.email === undefined), 'a kid sees no one else’s email');
  ok(await tablet.patch('/api/me', { name: 'Zoey', avatar: '🐸' }));
});

test('parents list and remove devices; removal signs the device out at once', async () => {
  const phone = browser();
  ok(await phone.post('/api/auth/pair/accept', { token: tokenOf(ok(await other.post(`/api/members/${kim.id}/pair`), 201).url), label: 'Kim’s phone' }), 201);
  ok(await phone.get('/api/me'));
  const { devices } = ok(await owner.get('/api/devices'));
  const mine = devices.find((d) => d.label === 'Kim’s phone');
  assert.deepStrictEqual([mine.member_name, typeof mine.id], ['Kim', 'string']);
  assert.ok(devices.length >= 2);
  assert.strictEqual((await phone.get('/api/devices')).status, 403);
  ok(await owner.del(`/api/devices/${mine.id}`));
  assert.strictEqual((await phone.get('/api/me')).status, 401);
  assert.strictEqual((await owner.del(`/api/devices/${mine.id}`)).status, 404);
  assert.strictEqual((await owner.del('/api/devices/' + 'a'.repeat(64))).status, 404);
});

test('only kids are paired, by a parent who is still a parent', async () => {
  assert.strictEqual((await owner.post(`/api/members/${ownerId}/pair`)).status, 400);
  assert.strictEqual((await t.as(null, 'POST', `/api/members/${kim.id}/pair`)).status, 401);
  const { url } = ok(await other.post(`/api/members/${zoe.id}/pair`), 201);
  const leeId = ok(await other.get('/api/me')).member.id;
  ok(await owner.patch(`/api/members/${leeId}/role`, { role: 'kid' }));
  assert.strictEqual((await browser().post('/api/auth/pair', { token: tokenOf(url) })).status, 404);
  ok(await owner.patch(`/api/members/${leeId}/role`, { role: 'parent' }));
});

test('PINs: shape, who sets them, and that nobody can read them back', async () => {
  for (const pin of ['123', '123456789', 'abcd', '12 34', 1234]) {
    assert.strictEqual((await owner.put('/api/me/pin', { pin })).status, 400, JSON.stringify(pin));
  }
  assert.strictEqual((await owner.put(`/api/members/${ownerId}/pin`, { pin: '1234' })).status, 400); // parents have the parent PIN
  ok(await owner.put('/api/me/pin', { pin: '2468' }));
  ok(await owner.put(`/api/members/${zoe.id}/pin`, { pin: '1357' }));
  const members = ok(await owner.get('/api/members')).members;
  assert.deepStrictEqual(members.filter((m) => m.has_pin).map((m) => m.name).sort(), ['Pat', 'Zoey']); // renamed by the device test
  assert.ok(!JSON.stringify(members).includes('scrypt'));
  const stored = (await t.db.query('SELECT pin_hash FROM member_pins')).rows;
  assert.ok(stored.every((r) => /^scrypt\$/.test(r.pin_hash) && !r.pin_hash.includes('2468')));
  ok(await other.put(`/api/members/${zoe.id}/pin`, { pin: '1357' }));
});

test('kid mode: one tap in, the parent PIN out, kid permissions in between', async () => {
  const lee = ok(await other.get('/api/me')).member;
  assert.strictEqual((await other.post('/api/session/switch', { memberId: kim.id })).json.code, 'pin_needed');
  ok(await other.put('/api/me/pin', { pin: '9753' }));
  assert.strictEqual((await other.post('/api/session/switch', { memberId: lee.id })).status, 404);
  assert.strictEqual((await other.post('/api/session/switch', { memberId: 999999 })).status, 404);

  ok(await other.post('/api/session/switch', { memberId: kim.id }));
  const me = ok(await other.get('/api/me'));
  assert.deepStrictEqual([me.member.id, me.session], [kim.id, { kind: 'user', acting: true }]);

  // A kid's permissions, enforced on the server.
  for (const [method, url, body] of [
    ['post', '/api/chores', { title: 'x', rewardType: 'points', rewardAmount: 1 }],
    ['post', '/api/invites', { role: 'kid' }],
    ['post', `/api/members/${zoe.id}/pair`],
    ['patch', '/api/household', { currency: '€' }],
    ['post', `/api/members/${zoe.id}/reset-link`],
    ['put', '/api/me/pin', { pin: '0000' }],
    ['put', `/api/members/${zoe.id}/pin`, { pin: '0000' }],
    ['get', '/api/devices'],
    ['post', '/api/auth/logout'],
    ['post', '/api/auth/password', { password: PASSWORD }],
    ['post', '/api/auth/oidc/start', { connect: true }],
    ['post', '/api/session/switch', { memberId: zoe.id }],
  ]) {
    const res = await other[method](url, body);
    assert.ok([403, 404].includes(res.status), `${method} ${url} gave ${res.status}`);
  }
  assert.ok(ok(await other.get('/api/members')).members.every((m) => m.id === kim.id || m.email === undefined));

  assert.strictEqual((await other.post('/api/session/back', { pin: '0000' })).status, 403);
  assert.strictEqual((await other.post('/api/session/back', {})).status, 403);
  ok(await other.post('/api/session/back', { pin: '9753' }));
  assert.deepStrictEqual(ok(await other.get('/api/me')).session, { kind: 'user', acting: false });
  assert.strictEqual((await other.post('/api/session/back', { pin: '9753' })).status, 409);
});

test('a kid’s PIN picks their profile', async () => {
  ok(await other.post('/api/session/switch', { memberId: kim.id }));
  ok(await other.post('/api/session/back', { pin: '9753' }));
  const needed = await other.post('/api/session/switch', { memberId: zoe.id });
  assert.deepStrictEqual([needed.status, needed.json.code], [403, 'kid_pin']);
  assert.strictEqual((await other.post('/api/session/switch', { memberId: zoe.id, pin: '0000' })).status, 403);
  ok(await other.post('/api/session/switch', { memberId: zoe.id, pin: '1357' }));
  assert.strictEqual(ok(await other.get('/api/me')).member.id, zoe.id);
  ok(await other.post('/api/session/back', { pin: '9753' }));
});

test('wrong PINs earn a growing delay on that session only', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const shared = browser();
  ok(await shared.post('/api/auth/login', { email: 'lee@x.test', password: PASSWORD }));
  ok(await shared.post('/api/session/switch', { memberId: kim.id }));
  for (let i = 0; i < 5; i++) assert.strictEqual((await shared.post('/api/session/back', { pin: '1111' })).status, 403);
  const held = await shared.post('/api/session/back', { pin: '9753' }); // even the right one waits
  assert.strictEqual(held.status, 429);
  assert.strictEqual(held.headers.get('retry-after'), '30');

  // Lee on another device is unaffected, and the delay ends.
  const elsewhere = browser();
  ok(await elsewhere.post('/api/auth/login', { email: 'lee@x.test', password: PASSWORD }));
  ok(await elsewhere.post('/api/session/switch', { memberId: kim.id }));
  ok(await elsewhere.post('/api/session/back', { pin: '9753' }));
  ctx.mock.timers.tick(31_000);
  ok(await shared.post('/api/session/back', { pin: '9753' }));
});

test('kid mode ends if the kid is made a parent', async () => {
  const me = browser();
  ok(await me.post('/api/auth/login', { email: 'lee@x.test', password: PASSWORD }));
  ok(await me.post('/api/session/switch', { memberId: kim.id }));
  ok(await owner.patch(`/api/members/${kim.id}/role`, { role: 'parent' }));
  assert.strictEqual(ok(await me.get('/api/me')).session.acting, false);
  ok(await owner.patch(`/api/members/${kim.id}/role`, { role: 'kid' }));
});

test('deleting a kid’s profile removes their devices and links', async () => {
  const made = ok(await owner.post('/api/members', { name: 'Temp' }), 201).member;
  const device = browser();
  ok(await device.post('/api/auth/pair/accept', { token: tokenOf(ok(await owner.post(`/api/members/${made.id}/pair`), 201).url) }), 201);
  await t.db.query('DELETE FROM memberships WHERE id = $1', [made.id]);
  assert.strictEqual((await device.get('/api/me')).status, 401);
  assert.strictEqual((await t.db.query('SELECT 1 FROM pairings WHERE member_id = $1', [made.id])).rowCount, 0);
});
