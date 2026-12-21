/**
 * members.js — family roster (everyone) + role management (parents).
 */

'use strict';

const express = require('express');
const db = require('../db');
const { requireParent } = require('../auth');

const router = express.Router();

router.get('/', (_req, res) => {
  res.json({ members: db.listMembers() });
});

router.patch('/:id/role', requireParent, (req, res) => {
  const id = Number(req.params.id);
  const { role } = req.body || {};
  if (!['parent', 'kid'].includes(role)) return res.status(400).json({ error: 'role must be parent or kid' });

  const target = db.getMemberById(id);
  if (!target) return res.status(404).json({ error: 'No such member' });
  if (target.role === 'parent' && role === 'kid' && db.parentCount() <= 1) {
    return res.status(400).json({ error: 'The family needs at least one parent' });
  }
  res.json({ member: db.setMemberRole(id, role) });
});

module.exports = router;
