/**
 * me.js — the signed-in member's own profile + balances.
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const portability = require('../portability');
const operator = require('../operator');
const privacy = require('../privacy');
const route = require('../route');
const { query } = require('../db');

const EMOJI_RE = /^\p{Extended_Pictographic}/u;

const router = express.Router();

router.get('/', handle(async (req, res, db, after) => {
  const household = await db.getHousehold();
  const isOwner = await db.isOwner(req.member.id);
  res.json({
    member: req.member,
    operator: !req.session.acting && await operator.isOperator(req.session.userId),
    balances: await db.balances(req.member.id),
    pending: req.member.role === 'parent' ? await db.pendingCounts() : undefined,
    session: { kind: req.session.kind, acting: req.session.acting },
    household: {
      name: household.name,
      currency: household.currency,
      timeZone: household.time_zone,
      shareLinks: household.share_links,
      ...(isOwner && {
        exportReminder: portability.reminderDue(household),
        canImport: await db.isEmpty(),
      }),
      isOwner,
      starterJobs: req.member.role === 'parent' && !(await db.listChores()).length,
    },
  });
}));

router.post('/privacy/accept', route(async (req, res) => {
  const page = privacy.current();
  if (!page) return res.status(404).json({ error: 'There is no privacy page to accept' });
  if (req.body?.version !== page.version) return res.status(409).json({ error: 'The privacy and terms just changed. Reload to read the new version.', code: 'privacy_changed' });
  if (!req.session.userId || req.session.acting) return res.status(403).json({ error: 'Ask a parent to do this' });
  await privacy.record({ query }, req.session.userId, page.version);
  res.json({ ok: true });
}));

router.patch('/', handle(async (req, res, db, after) => {
  const { name, avatar } = req.body || {};
  const cleanName = String(name ?? req.member.name).trim().slice(0, 60);
  const cleanAvatar = String(avatar ?? req.member.avatar).trim().slice(0, 8);
  if (!cleanName) return res.status(400).json({ error: 'Name is required' });
  if (!EMOJI_RE.test(cleanAvatar)) return res.status(400).json({ error: 'Avatar must be an emoji' });
  res.json({ member: await db.updateMemberProfile(req.member.id, { name: cleanName, avatar: cleanAvatar }) });
}));

module.exports = router;
