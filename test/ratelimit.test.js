'use strict';

// Per-address limits, and which address counts behind a proxy.

const test = require('node:test');
const assert = require('node:assert');
const { startApp } = require('./helpers');

let t;
test.before(async () => { t = await startApp({ env: { RATE_LIMITS: 'on', TRUST_PROXY: '1' } }); });
test.after(() => t.stop());

let n = 0; // a different e-mail each time, so the per-account delay does not get in the way
const login = (ip) => t.as(null, 'POST', '/api/auth/login', { email: `nobody${n++}@x.test`, password: 'wrong wrong wrong' },
  ip ? { 'x-forwarded-for': ip } : {});

test('sign-in attempts are limited per address, with a wait time', async () => {
  for (let i = 0; i < 20; i++) assert.strictEqual((await login('203.0.113.7')).status, 401);
  const over = await login('203.0.113.7');
  assert.strictEqual(over.status, 429);
  assert.strictEqual(over.json.code, 'rate_limited');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.match(over.json.error, /try again in/);
});

test('behind a proxy, each client address has its own count', async () => {
  assert.strictEqual((await login('203.0.113.8')).status, 401);
  assert.strictEqual((await login('203.0.113.9')).status, 401);
  assert.strictEqual((await login('203.0.113.7')).status, 429);
  // A forged chain only adds the left-hand entries; the address the proxy saw is what counts.
  assert.strictEqual((await login('198.51.100.1, 203.0.113.7')).status, 429);
  assert.strictEqual((await login('198.51.100.2, 203.0.113.10')).status, 401);
});

test('other limits are separate, and public share pages are limited', async () => {
  const other = { 'x-forwarded-for': '203.0.113.20' };
  assert.strictEqual((await t.as(null, 'POST', '/api/auth/household-link', { token: 'x' }, other)).status, 404);
  for (let i = 0; i < 120; i++) assert.strictEqual((await t.as(null, 'GET', '/share/aaaaaaaaaaaaaaaa', undefined, other)).status, 404);
  assert.strictEqual((await t.as(null, 'GET', '/share/aaaaaaaaaaaaaaaa', undefined, other)).status, 429);
});

test('the general limit applies to everything under /api', async () => {
  const { hit } = require('../src/ratelimit');
  let wait = 0;
  for (let i = 0; i < 601 && !wait; i++) wait = hit('general', 'test-address');
  assert.ok(wait > 0);
  assert.strictEqual(hit('general', 'someone-else'), 0);
});

test('addresses are grouped sensibly and the proxy setting parses', () => {
  const { addressOf, trustProxySetting } = require('../src/ratelimit');
  assert.strictEqual(addressOf({ ip: '::ffff:192.0.2.5' }), '192.0.2.5');
  assert.strictEqual(addressOf({ ip: '2001:db8:1:2:aaaa:bbbb:cccc:dddd' }), addressOf({ ip: '2001:db8:1:2:1:2:3:4' }));
  const keep = process.env.TRUST_PROXY;
  try {
    for (const [v, want] of [['', false], ['off', false], ['1', 1], ['true', true], ['loopback', 'loopback']]) {
      process.env.TRUST_PROXY = v;
      assert.strictEqual(trustProxySetting(), want, v);
    }
  } finally { process.env.TRUST_PROXY = keep; }
});
