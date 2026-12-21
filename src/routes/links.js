/**
 * links.js — signed-in parents handing out invite and password-reset links.
 */

'use strict';

const express = require('express');
const accounts = require('../accounts');
const route = require('../route');
const { requireParent } = require('../auth');

const router = express.Router();

router.post('/invites', requireParent, route(async (req, res) => {
  res.status(201).json(await accounts.createInvite(req.householdId, req.member, req.body?.role));
}));

router.post('/members/:id/reset-link', requireParent, route(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) return res.status(404).json({ error: 'No such member' });
  res.status(201).json(await accounts.createReset(req.householdId, req.member, id));
}));

module.exports = router;
