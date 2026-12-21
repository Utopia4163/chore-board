/**
 * me.js — the signed-in member's own profile + balances.
 */

'use strict';

const express = require('express');
const db = require('../db');

const CURRENCY = process.env.CURRENCY_SYMBOL || '$';
const EMOJI_RE = /^\p{Extended_Pictographic}/u;

const router = express.Router();

router.get('/', (req, res) => {
  res.json({
    member: req.member,
    balances: db.balances(req.member.id),
    pending: req.member.role === 'parent' ? db.pendingCounts() : undefined,
    config: { currency: CURRENCY },
  });
});

router.patch('/', (req, res) => {
  const { name, avatar } = req.body || {};
  const cleanName = String(name ?? req.member.name).trim().slice(0, 60);
  const cleanAvatar = String(avatar ?? req.member.avatar).trim().slice(0, 8);
  if (!cleanName) return res.status(400).json({ error: 'Name is required' });
  if (!EMOJI_RE.test(cleanAvatar)) return res.status(400).json({ error: 'Avatar must be an emoji' });
  res.json({ member: db.updateMemberProfile(req.member.id, { name: cleanName, avatar: cleanAvatar }) });
});

module.exports = router;
