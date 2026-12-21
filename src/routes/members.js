/**
 * members.js — family roster (everyone) + role management (parents).
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { requireParent } = require('../auth');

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

module.exports = router;
