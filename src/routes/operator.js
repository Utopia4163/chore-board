/**
 * operator.js — /api/operator/*. The operator needs no household, so this sits
 * before the household identity check and has its own: a signed-in account
 * whose e-mail is in OPERATOR_EMAILS. Never exposes a household's contents.
 */

'use strict';

const express = require('express');
const route = require('../route');
const { sessionInfo } = require('../sessions');
const operator = require('../operator');

const router = express.Router();

router.use(route(async (req, res) => {
  const session = await sessionInfo(req, res);
  if (!session?.userId || session.actingId || !await operator.isOperator(session.userId)) {
    // Not even a hint that this page exists.
    return res.status(404).json({ error: 'Not found' });
  }
  req.operatorId = session.userId;
  req.next();
}));

const wrap = (fn) => route(async (req, res) => { await fn(req, res); });

router.get('/households', wrap(async (req, res) => res.json({ households: await operator.listHouseholds() })));
router.get('/links', wrap(async (req, res) => res.json({ links: await operator.pendingLinks() })));
router.post('/links', wrap(async (req, res) => res.status(201).json(await operator.createLink(req.operatorId, req.body?.note, req.body?.email))));
router.delete('/links/:id', wrap(async (req, res) => { await operator.cancelLink(req.params.id); res.json({ ok: true }); }));
router.post('/households/:id/suspend', wrap(async (req, res) => { await operator.setSuspended(req.params.id, true); res.json({ ok: true }); }));
router.post('/households/:id/unsuspend', wrap(async (req, res) => { await operator.setSuspended(req.params.id, false); res.json({ ok: true }); }));
router.delete('/households/:id', wrap(async (req, res) => {
  await operator.deleteHousehold(req.params.id, req.body?.confirm);
  res.json({ ok: true });
}));

module.exports = router;
