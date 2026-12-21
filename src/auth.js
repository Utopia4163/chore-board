/**
 * auth.js — TEMPORARY identity, until real sign-in is built.
 *
 * There is no sign-in yet: every request is the one person named in
 * TEMP_IDENTITY_EMAIL. Never expose an instance running this to a network you
 * don't fully trust. Request headers are deliberately ignored.
 *
 * The very first member becomes a parent, so a fresh install bootstraps itself.
 */

'use strict';

const db = require('./db');

function displayNameFrom(email) {
  const stem = email.split('@')[0].replace(/[._-]+/g, ' ').trim();
  return (stem.charAt(0).toUpperCase() + stem.slice(1)).slice(0, 60) || email;
}

/** Attach req.member (auto-provisioning on first sight) or 401. */
function identify(req, res, next) {
  const email = (process.env.TEMP_IDENTITY_EMAIL || '').trim().toLowerCase();
  if (!email) {
    return res.status(401).json({ error: 'Sign-in is not built yet. Set TEMP_IDENTITY_EMAIL to try the app.' });
  }

  req.member = db.getMemberByEmail(email) || db.createMember({
    email,
    name: displayNameFrom(email),
    role: db.memberCount() === 0 ? 'parent' : 'kid',
  });
  next();
}

/** Gate for parent-only endpoints. */
function requireParent(req, res, next) {
  if (req.member.role !== 'parent') {
    return res.status(403).json({ error: 'Parents only' });
  }
  next();
}

module.exports = { identify, requireParent };
