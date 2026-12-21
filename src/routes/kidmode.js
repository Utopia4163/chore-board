/**
 * kidmode.js — kid profiles, paired devices, PINs and kid mode.
 */

'use strict';

const express = require('express');
const accounts = require('../accounts');
const kidmode = require('../kidmode');
const route = require('../route');
const { handle } = require('../handle');
const { requireParent } = require('../auth');

const router = express.Router();
const EMOJI_RE = /^\p{Extended_Pictographic}/u;

const memberId = (req) => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : 0;
};

/** What only the person themselves, not a kid mode on their device, may do. */
const notInKidMode = (req, res, next) => {
  if (req.session.acting || req.session.kind === 'device') return res.status(403).json({ error: 'Ask a parent to do this' });
  next();
};

// A kid with no account yet.
router.post('/members', requireParent, handle(async (req, res, db) => {
  const name = String(req.body?.name ?? '').trim().slice(0, 60);
  const avatar = String(req.body?.avatar ?? '🙂').trim().slice(0, 8);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!EMOJI_RE.test(avatar)) return res.status(400).json({ error: 'Avatar must be an emoji' });
  res.status(201).json({ member: await db.createProfile({ name, avatar }) });
}));

// Link an account to a profile that has none.
router.post('/members/:id/invite', requireParent, route(async (req, res) => {
  res.status(201).json(await accounts.createProfileInvite(req.householdId, req.member, memberId(req)));
}));

router.post('/members/:id/pair', requireParent, route(async (req, res) => {
  res.status(201).json(await kidmode.createPairing(req.householdId, req.member, memberId(req)));
}));

// A kid's PIN picks their profile on a signed-in device. Parents set it.
router.put('/members/:id/pin', requireParent, route(async (req, res) => {
  const id = memberId(req);
  await requireKid(req, id);
  await kidmode.setPin(req.householdId, id, req.body?.pin);
  res.json({ ok: true });
}));
router.delete('/members/:id/pin', requireParent, route(async (req, res) => {
  const id = memberId(req);
  await requireKid(req, id);
  await kidmode.clearPin(req.householdId, id);
  res.json({ ok: true });
}));

async function requireKid(req, id) {
  const { query } = require('../db');
  const { rows } = await query('SELECT role FROM memberships WHERE household_id = $1 AND id = $2 AND removed_at IS NULL', [req.householdId, id]);
  if (!rows[0]) throw new accounts.Refused(404, 'No such member');
  if (rows[0].role !== 'kid') throw new accounts.Refused(400, 'Only a kid can have a profile PIN. Parents use the parent PIN.');
}

// The parent PIN ends kid mode.
router.put('/me/pin', requireParent, notInKidMode, route(async (req, res) => {
  await kidmode.setPin(req.householdId, req.member.id, req.body?.pin);
  res.json({ ok: true });
}));

router.post('/session/switch', requireParent, route(async (req, res) => {
  await kidmode.switchTo(req.session, { ...req.member, household_id: req.householdId }, Number(req.body?.memberId), req.body?.pin);
  res.json({ ok: true });
}));
// In kid mode req.member is the kid, so the parent is found through the session.
router.post('/session/back', route(async (req, res) => {
  await kidmode.switchBack(req.session, req.session.actorId, req.body?.pin);
  res.json({ ok: true });
}));

router.get('/devices', requireParent, route(async (req, res) => {
  res.json({ devices: await kidmode.listDevices(req.householdId) });
}));
router.delete('/devices/:id', requireParent, route(async (req, res) => {
  await kidmode.removeDevice(req.householdId, req.params.id);
  res.json({ ok: true });
}));

module.exports = router;
