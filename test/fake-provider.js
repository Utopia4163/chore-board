'use strict';

// A minimal OpenID Connect provider for tests: discovery, signing keys and a
// token endpoint that checks the client secret and PKCE and returns a signed ID token.

const http = require('http');
const crypto = require('crypto');

async function startProvider({ clientId = 'cb-client', clientSecret = 'cb-secret', port = 0 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  let issuer;

  const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const sign = (claims) => {
    const body = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/.well-known/openid-configuration') {
      return send(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (req.url.startsWith('/authorize')) { // for driving a real browser: approves as `provider.signedInAs`
      const p = new URL(req.url, issuer).searchParams;
      if (!api.signedInAs) { res.writeHead(302, { location: `${p.get('redirect_uri')}?error=access_denied&state=${p.get('state')}` }); return res.end(); }
      const code = crypto.randomBytes(12).toString('hex');
      codes.set(code, { claims: api.signedInAs, nonce: p.get('nonce'), challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri') });
      res.writeHead(302, { location: `${p.get('redirect_uri')}?code=${code}&state=${p.get('state')}` });
      return res.end();
    }
    if (req.url === '/jwks') return send(200, { keys: [jwk] });
    if (req.url === '/token' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      // RFC 6749 §2.3.1: both parts are form-encoded before being joined.
      const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString()
        .split(':').map((part) => decodeURIComponent(part.replace(/\+/g, ' '))).join(':');
      if (basic !== `${clientId}:${clientSecret}`) return send(401, { error: 'invalid_client' });
      const grant = codes.get(form.get('code'));
      codes.delete(form.get('code')); // codes work once
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      if (!grant || challenge !== grant.challenge || form.get('redirect_uri') !== grant.redirectUri) return send(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      return send(200, {
        access_token: 'unused', token_type: 'Bearer', expires_in: 300,
        id_token: sign({ iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: grant.nonce, ...grant.claims }),
      });
    }
    return send(404, {});
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${port || server.address().port}`;

  const api = {
    issuer, clientId, clientSecret, signedInAs: null,
    /** The person approves at the provider: returns the code the browser is sent back with. */
    approve(authorizeUrl, claims) {
      const url = new URL(authorizeUrl);
      assertEqual(url.origin, issuer);
      const p = url.searchParams;
      assertEqual(p.get('code_challenge_method'), 'S256');
      assertEqual(p.get('response_type'), 'code');
      const code = crypto.randomBytes(12).toString('hex');
      codes.set(code, { claims, nonce: p.get('nonce'), challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri') });
      return { code, state: p.get('state'), redirectUri: p.get('redirect_uri') };
    },
    close: () => { server.closeAllConnections(); server.close(); },
  };
  return api;
}

function assertEqual(a, b) {
  if (a !== b) throw new Error(`fake provider: expected ${b}, got ${a}`);
}

module.exports = { startProvider };
