/**
 * rewards.js — ledger history, point redemptions, and cash payouts.
 *
 * Members see their own ledger and file redemption requests; parents review
 * redemptions and record cash payouts (both land in the ledger as negative
 * entries, so balances always derive from one table).
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { requireParent } = require('../auth');

const router = express.Router();

// ─── Ledger ──────────────────────────────────────────────────────────────────

router.get('/ledger', handle(async (req, res, db, after) => {
  let memberId = req.member.id;
  if (req.query.memberId && req.member.role === 'parent') {
    memberId = Number(req.query.memberId);
  }
  res.json({ entries: await db.listLedger(memberId), balances: await db.balances(memberId) });
}));

// ─── Redemptions ─────────────────────────────────────────────────────────────

router.get('/redemptions', handle(async (req, res, db, after) => {
  const rows = await db.listRedemptions(req.member.role === 'parent' ? null : req.member.id);
  res.json({ redemptions: rows });
}));

router.post('/redemptions', handle(async (req, res, db, after) => {
  const points = Math.round(Number((req.body || {}).points));
  const wish = String((req.body || {}).wish || '').trim().slice(0, 200);
  if (!Number.isFinite(points) || points < 1) return res.status(400).json({ error: 'Points must be at least 1' });
  const { points: have } = await db.balances(req.member.id);
  if (points > have) return res.status(400).json({ error: `You only have ${have} points` });
  res.status(201).json({ redemption: await db.createRedemption({ memberId: req.member.id, points, wish }) });
}));

router.post('/redemptions/:id/approve', requireParent, handle(async (req, res, db, after) => {
  const r = await db.getRedemption(req.params.id);
  if (!r) return res.status(404).json({ error: 'No such request' });
  if (r.status !== 'pending') return res.status(409).json({ error: 'Already decided' });
  const { points: have } = await db.balances(r.member_id);
  if (r.points > have) return res.status(400).json({ error: `They only have ${have} points now` });
  const note = String((req.body || {}).note || '').trim().slice(0, 300) || null;
  res.json({ redemption: await db.approveRedemption(r.id, req.member.id, note) });
}));

router.post('/redemptions/:id/decline', requireParent, handle(async (req, res, db, after) => {
  const r = await db.getRedemption(req.params.id);
  if (!r) return res.status(404).json({ error: 'No such request' });
  if (r.status !== 'pending') return res.status(409).json({ error: 'Already decided' });
  const note = String((req.body || {}).note || '').trim().slice(0, 300) || null;
  res.json({ redemption: await db.declineRedemption(r.id, req.member.id, note) });
}));

// ─── Payouts (parent records handing over cash) ──────────────────────────────

router.post('/payouts', requireParent, handle(async (req, res, db, after) => {
  const memberId = Number((req.body || {}).memberId);
  const amountCents = Math.round(Number((req.body || {}).amountCents));
  const note = String((req.body || {}).note || '').trim().slice(0, 200) || 'Cash payout';
  if (!await db.getMemberById(memberId)) return res.status(404).json({ error: 'No such member' });
  if (!Number.isFinite(amountCents) || amountCents < 1) return res.status(400).json({ error: 'Amount must be positive' });
  const { moneyCents } = await db.balances(memberId);
  if (amountCents > moneyCents) return res.status(400).json({ error: 'That is more than they are owed' });
  res.status(201).json({ entry: await db.addLedgerEntry({ memberId, kind: 'money', amount: -amountCents, note }) });
}));

module.exports = router;
