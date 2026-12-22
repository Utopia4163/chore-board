/**
 * signin.js — everything usable without being signed in.
 */

'use strict';

const express = require('express');
const accounts = require('../accounts');
const oidc = require('../oidc');
const { localSignIn, oidcSettings, householdCreation, providerButtonOnInviteOnly } = require('../config');
const { query } = require('../db');
const route = require('../route');
const { startSession, sessionInfo, sessionUser, endSession } = require('../sessions');
const kidmode = require('../kidmode');
const privacy = require('../privacy');
const privacyVersion = () => { const p = privacy.current(); return p ? { version: p.version, title: p.title } : null; };
const operator = require('../operator');
const { findMembershipByUser } = require('../db');

const router = express.Router();

/** Run an action that returns a user id, then sign that user in. */
const signsIn = (action, status = 200) => route(async (req, res) => {
  await startSession(req, res, await action(req.body || {}));
  res.status(status).json({ ok: true });
});

/** The signed-in account, who must exist; a response is sent otherwise. */
const needUser = (handler) => route(async (req, res) => {
  const session = await sessionInfo(req, res);
  if (!session?.userId) return res.status(401).json({ error: 'Please sign in' });
  if (session.actingId) return res.status(403).json({ error: 'Ask a parent to do this' });
  await handler(req, res, session.userId);
});

router.get('/state', route(async (req, res) => {
  const userId = await sessionUser(req, res);
  const provider = oidcSettings();
  const state = {
    signedIn: Boolean(userId),
    hasHousehold: Boolean(userId && await findMembershipByUser(userId)),
    local: localSignIn(),
    oidc: provider ? { name: provider.name, ...(providerButtonOnInviteOnly() && { inviteOnly: true }) } : null,
    canCreateHousehold: false,
    creation: householdCreation(),
    privacy: privacyVersion(),
    operator: Boolean(userId && await operator.isOperator(userId)),
  };
  if (userId) {
    const method = await accounts.methodOf(userId);
    state.canCreateHousehold = await accounts.canCreateHousehold(method);
    state.connected = {
      oidc: method === 'oidc',
      password: (await query('SELECT has_password FROM users WHERE id = $1', [userId])).rows[0].has_password,
    };
  } else {
    state.canCreateHousehold = state.local && await accounts.canCreateHousehold('local');
  }
  res.json(state);
}));

// Does this household link still work? (The page it opens asks before showing a form.)
router.post('/household-link', route(async (req, res) => {
  res.json(await accounts.describeLink(req.body?.token));
}));

router.post('/signup', signsIn(accounts.signUp, 201));
router.post('/login', signsIn(accounts.signIn));
// Single sign-on. `connect` adds the provider to the account that is signed in now.
router.post('/oidc/start', route(async (req, res) => {
  if (!oidcSettings()) return res.status(404).json({ error: 'Single sign-on is not set up here' });
  const userId = req.body?.connect ? await sessionUser(req, res) : null;
  if (req.body?.connect && !userId) return res.status(401).json({ error: 'Please sign in' });
  res.json({ url: await oidc.start(res, userId, req.body?.permit) });
}));
router.get('/oidc/callback', route(async (req, res) => {
  res.redirect(303, await oidc.finish(req, res));
}));

router.post('/delete-account', needUser(async (req, res, userId) => {
  await accounts.deleteAccount(userId, req.body || {});
  await endSession(req, res);
  res.json({ ok: true });
}));
router.post('/household', needUser(async (req, res, userId) => {
  await accounts.createHouseholdFor(userId, req.body || {});
  res.status(201).json({ ok: true });
}));
router.post('/invite/join', needUser(async (req, res, userId) => {
  await accounts.joinWithInvite(userId, req.body || {});
  res.status(201).json({ ok: true });
}));
router.post('/password', needUser(async (req, res, userId) => {
  await accounts.addPassword(userId, req.body || {});
  res.json({ ok: true });
}));

router.post('/logout', route(async (req, res) => {
  const session = await sessionInfo(req, res);
  if (session && (session.kind === 'device' || session.actingId)) {
    return res.status(403).json({ error: 'Ask a parent to do this' });
  }
  await endSession(req, res);
  res.json({ ok: true });
}));

// Tokens travel in the body, never in a URL that could end up in a log.
router.post('/invite', route(async (req, res) => res.json(await accounts.describeInvite(req.body?.token))));
router.post('/invite/accept', signsIn(accounts.acceptInvite, 201));
router.post('/pair', route(async (req, res) => res.json(await kidmode.describePairing(req.body?.token))));
router.post('/pair/accept', route(async (req, res) => {
  await kidmode.pairDevice(req, res, req.body || {});
  res.status(201).json({ ok: true });
}));
router.post('/reset', route(async (req, res) => res.json(await accounts.describeReset(req.body?.token))));
router.post('/reset/complete', signsIn(accounts.resetPassword));

module.exports = router;
