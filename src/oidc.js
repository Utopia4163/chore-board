/**
 * oidc.js — single sign-on with one OpenID Connect provider (authorization
 * code flow with PKCE). A person is identified by (issuer, subject), never by
 * email: an identity is attached to an account only by creating the account or
 * by connecting while already signed in.
 */

'use strict';

const { APP_URL, oidcSettings, isPrivateHost } = require('./config');
const { query, transaction } = require('./db');
const { newToken, hashToken } = require('./tokens');
const { mayMakeAccount } = require('./accounts');
const { sessionUser, startSession } = require('./sessions');

const REDIRECT_URI = `${APP_URL}/api/auth/oidc/callback`;
const FLOW_MS = 10 * 60_000;
const COOKIE = 'cb_oidc';
const COOKIE_OPTIONS = { httpOnly: true, secure: APP_URL.startsWith('https:'), sameSite: 'lax', path: '/' };
const SWEEP_MS = 7 * 86400_000;

let libraryPromise;
const library = () => (libraryPromise ||= import('openid-client'));

let cached; // { key, config }

/**
 * How the client proves itself at the token endpoint. The standard header form
 * percent-encodes characters such as "-" and ".", which Google does not decode
 * (it answers invalid_client), so Google gets the secret in the request body.
 */
function clientAuth(client, issuer, secret) {
  return issuer.hostname === 'accounts.google.com' ? client.ClientSecretPost(secret) : client.ClientSecretBasic(secret);
}

/** The provider's settings, found through its discovery document (remembered). */
async function providerConfig() {
  const settings = oidcSettings();
  const key = `${settings.issuer}|${settings.clientId}|${settings.clientSecret}`;
  if (cached?.key === key) return cached.config;
  const client = await library();
  const issuer = new URL(settings.issuer);
  // A plain-http provider is only trusted on a private network.
  const insecure = issuer.protocol === 'http:' && isPrivateHost(issuer.hostname);
  const config = await client.discovery(issuer, settings.clientId, undefined,
    clientAuth(client, issuer, settings.clientSecret), insecure ? { execute: [client.allowInsecureRequests] } : undefined);
  cached = { key, config };
  return config;
}

/** Begin a sign-in (or, with userId, a connect). Returns the provider's address. */
async function start(res, userId = null, permit = null) {
  const client = await library();
  const config = await providerConfig();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const verifier = client.randomPKCECodeVerifier();
  await query('DELETE FROM oidc_flows WHERE expires_at < $1', [Date.now()]);
  await query('INSERT INTO oidc_flows (state_hash, verifier, nonce, user_id, permit_hash, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [hashToken(state), verifier, nonce, userId, permit ? hashToken(String(permit)) : null, Date.now() + FLOW_MS]);
  // The cookie ties the flow to this browser, so a link someone else started is useless.
  res.cookie(COOKIE, state, { ...COOKIE_OPTIONS, maxAge: FLOW_MS });
  return client.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT_URI,
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  }).href;
}

const cookieState = (req) => /(?:^|;\s*)cb_oidc=([\w-]+)/.exec(req.headers.cookie || '')?.[1];

class Failed extends Error {}
const fail = (code) => { throw new Failed(code); };

/** Finish the redirect back from the provider; returns where to send the browser. */
async function finish(req, res) {
  res.clearCookie(COOKIE, COOKIE_OPTIONS);
  try {
    const state = String(req.query.state || '');
    if (!state || cookieState(req) !== state) fail('failed');
    const flow = (await query('DELETE FROM oidc_flows WHERE state_hash = $1 AND expires_at > $2 RETURNING verifier, nonce, user_id, permit_hash',
      [hashToken(state), Date.now()])).rows[0];
    if (!flow) fail('failed');
    if (req.query.error) fail(req.query.error === 'access_denied' ? 'cancelled' : 'failed');

    const client = await library();
    const config = await providerConfig();
    const tokens = await client.authorizationCodeGrant(config, new URL(req.originalUrl, APP_URL), {
      pkceCodeVerifier: flow.verifier, expectedNonce: flow.nonce, expectedState: state, idTokenExpected: true,
    });
    const claims = tokens.claims();
    const issuer = config.serverMetadata().issuer;

    if (flow.user_id) {
      if (await sessionUser(req, res) !== flow.user_id) fail('failed');
      await connect(flow.user_id, issuer, claims);
    } else {
      await startSession(req, res, await userFor(issuer, claims, flow.permit_hash));
    }
    return '/';
  } catch (err) {
    if (!(err instanceof Failed)) console.warn('[oidc] sign-in failed:', err.message, err.error || '', err.error_description || '');
    return `/#sign-in-error=${err instanceof Failed ? err.message : 'failed'}`;
  }
}

async function connect(userId, issuer, claims) {
  const existing = (await query('SELECT user_id FROM identities WHERE issuer = $1 AND subject = $2', [issuer, claims.sub])).rows[0];
  if (existing) return existing.user_id === userId ? undefined : fail('already_connected');
  try {
    await query('INSERT INTO identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
      [issuer, claims.sub, userId, Date.now()]);
  } catch (err) {
    if (err.code === '23505') fail('already_connected'); // this account already has one from this provider
    throw err;
  }
}

/** The account for this identity, made on first sight (with no household yet). */
async function userFor(issuer, claims, permitHash) {
  const found = (await query('SELECT user_id FROM identities WHERE issuer = $1 AND subject = $2', [issuer, claims.sub])).rows[0];
  if (found) return found.user_id;

  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase().slice(0, 254) : '';
  if (!email || claims.email_verified === false) fail('no_email');
  const userId = await transaction(async (client) => {
    // People who signed in and never joined anything are not kept for long.
    await client.query(
      `DELETE FROM users u WHERE u.password_hash IS NULL AND u.created_at < $1
         AND EXISTS (SELECT 1 FROM identities i WHERE i.user_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)`, [Date.now() - SWEEP_MS]);
    if ((await client.query('SELECT 1 FROM users WHERE email = $1', [email])).rows[0]) fail('email_taken');
    if (!await mayMakeAccount(client, email, permitHash)) fail('not_invited');
    const id = (await client.query('INSERT INTO users (email, created_at) VALUES ($1, $2) RETURNING id', [email, Date.now()])).rows[0].id;
    await client.query('INSERT INTO identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
      [issuer, claims.sub, id, Date.now()]);
    return id;
  }).catch((err) => (err.code === '23505' ? fail('email_taken') : Promise.reject(err)));
  return userId;
}

module.exports = { start, finish, clientAuth };
