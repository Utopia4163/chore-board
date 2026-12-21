'use strict';

// HOUSEHOLD_CREATION=open on a private address.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');
const { isPrivateHost } = require('../src/config');

test('which addresses count as private', () => {
  for (const host of ['localhost', 'nas', 'pi.local', 'box.home.arpa', '10.1.2.3', '192.168.1.5', '172.20.0.1', '100.100.1.1', '127.0.0.1', '[::1]', '[fd00::1]']) {
    assert.ok(isPrivateHost(host), host);
  }
  for (const host of ['chores.example.com', '8.8.8.8', '172.32.0.1', '[2001:db8::1]']) {
    assert.ok(!isPrivateHost(host), host);
  }
});

test('open: a private instance lets further households sign up, kept apart', async (ctx) => {
  process.env.HOUSEHOLD_CREATION = 'open';
  const t = await startApp({ appUrl: 'http://chores.local' });
  ctx.after(() => t.stop());
  for (const name of ['one', 'two']) {
    const res = await t.as(null, 'POST', '/api/auth/signup', { name, email: `${name}@x.test`, password: 'correct horse battery' });
    assert.strictEqual(res.status, 201, res.text);
    assert.match(res.headers.get('set-cookie'), /^cb_session=/);
    assert.doesNotMatch(res.headers.get('set-cookie'), /Secure/);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const members = (await t.as(null, 'GET', '/api/members', undefined, { cookie })).json.members;
    assert.deepStrictEqual(members.map((m) => m.name), [name]);
  }
});
