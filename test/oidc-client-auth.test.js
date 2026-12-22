'use strict';

const test = require('node:test');
const assert = require('node:assert');

process.env.DATABASE_URL ||= process.env.TEST_DATABASE_URL || 'postgres://unused@127.0.0.1/unused';
const { clientAuth } = require('../src/oidc');

/** What actually goes on the wire for a token request. */
async function sent(issuer) {
  const client = await import('openid-client');
  const headers = new Headers();
  const body = new URLSearchParams();
  clientAuth(client, new URL(issuer), 'GOC-se_cret')({}, { client_id: '12-ab.apps.example' }, body, headers);
  return { headers, body };
}

test('Google gets the client id and secret unencoded in the body', async () => {
  const { headers, body } = await sent('https://accounts.google.com');
  assert.strictEqual(headers.get('authorization'), null);
  assert.deepStrictEqual([body.get('client_id'), body.get('client_secret')], ['12-ab.apps.example', 'GOC-se_cret']);
});

test('other providers keep the authorization header', async () => {
  const { headers, body } = await sent('https://auth.example.org');
  assert.match(headers.get('authorization'), /^Basic /);
  assert.strictEqual(body.get('client_secret'), null);
});
