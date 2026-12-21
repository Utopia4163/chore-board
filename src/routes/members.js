/**
 * members.js — family roster (everyone) + role management (parents).
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { requireParent } = require('../auth');
const route = require('../route');
const accounts = require('../accounts');
const { inHousehold } = require('../db');

const router = express.Router();

router.get('/', handle(async (req, res, db, after) => {
  const members = await db.listMembers();
  // Kids see who is in the family, and their own email, not everyone's.
  res.json({ members: req.member.role === 'parent' ? members
    : members.map(({ email, ...rest }) => (rest.id === req.member.id ? { email, ...rest } : rest)) });
}));

router.patch('/:id/role', requireParent, handle(async (req, res, db, after) => {
  const id = req.params.id;
  const { role } = req.body || {};
  if (!['parent', 'kid'].includes(role)) return res.status(400).json({ error: 'role must be parent or kid' });

  if (!await db.isOwner(req.member.id)) return res.status(403).json({ error: 'Only the household owner can promote or demote' });
  const target = await db.getMemberById(id);
  if (!target) return res.status(404).json({ error: 'No such member' });
  if (target.role === 'parent' && role === 'kid' && (await db.parentCount()) <= 1) {
    return res.status(400).json({ error: 'The family needs at least one parent' });
  }
  if (role !== 'parent' && await db.isOwner(id)) {
    return res.status(400).json({ error: 'The owner is always a parent' });
  }
  res.json({ member: await db.setMemberRole(id, role) });
}));

// Remove someone: they lose access and devices; their history stays.
router.delete('/:id', requireParent, route(async (req, res) => {
  const id = Number(req.params.id);
  const target = Number.isInteger(id) && id > 0 && id <= 2147483647
    && await inHousehold(req.householdId, {}, (db) => db.getMemberById(id));
  if (!target) return res.status(404).json({ error: 'No such member' });
  if (target.id === req.member.id) return res.status(400).json({ error: 'To leave, delete your account from your profile' });
  if (target.is_owner) return res.status(400).json({ error: 'The owner cannot be removed. Transfer ownership first.' });
  if (target.role === 'parent' && !req.member.is_owner) return res.status(403).json({ error: 'Only the household owner can remove a parent' });
  await accounts.removeMember(req.householdId, req.member.id, id);
  res.json({ ok: true });
}));

module.exports = router;
