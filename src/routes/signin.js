/**
 * signin.js — everything usable without being signed in.
 */

'use strict';

const express = require('express');
const accounts = require('../accounts');
const route = require('../route');
const { startSession, sessionUser, endSession } = require('../sessions');
const { findMembershipByUser } = require('../db');

const router = express.Router();

/** Run an action that returns a user id, then sign that user in. */
const signsIn = (action, status = 200) => route(async (req, res) => {
  await startSession(req, res, await action(req.body || {}));
  res.status(status).json({ ok: true });
});

router.get('/state', route(async (req, res) => {
  const userId = await sessionUser(req, res);
  res.json({
    signedIn: Boolean(userId),
    hasHousehold: Boolean(userId && await findMembershipByUser(userId)),
    canCreateHousehold: await accounts.canCreateHousehold(),
  });
}));

router.post('/signup', signsIn(accounts.signUp, 201));
router.post('/login', signsIn(accounts.signIn));
router.post('/logout', route(async (req, res) => {
  await endSession(req, res);
  res.json({ ok: true });
}));

// Tokens travel in the body, never in a URL that could end up in a log.
router.post('/invite', route(async (req, res) => res.json(await accounts.describeInvite(req.body?.token))));
router.post('/invite/accept', signsIn(accounts.acceptInvite, 201));
router.post('/reset', route(async (req, res) => res.json(await accounts.describeReset(req.body?.token))));
router.post('/reset/complete', signsIn(accounts.resetPassword));

module.exports = router;
