/**
 * auth.js — who is making this request.
 */

'use strict';

const { APP_URL } = require('./config');
const { findMembershipByUser, inHousehold } = require('./db');
const { sessionUser } = require('./sessions');

const APP_ORIGIN = new URL(APP_URL).origin;

/** Attach req.householdId and req.member from the session, or refuse. */
async function identify(req, res, next) {
  try {
    const userId = await sessionUser(req, res);
    if (!userId) return res.status(401).json({ error: 'Please sign in' });
    const found = await findMembershipByUser(userId);
    if (!found) return res.status(403).json({ error: 'You are not in a household. Ask for an invite link.' });
    req.householdId = found.household_id;
    req.member = await inHousehold(found.household_id, {}, (db) => db.getMemberById(found.id));
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Refuse writes sent by other websites. Browsers say where a request comes
 * from: Sec-Fetch-Site on secure addresses, Origin otherwise. Requests with
 * neither are not from a browser page, so carry no victim's cookie.
 */
function sameSiteWrites(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  let ok = true;
  if (site) ok = site === 'same-origin' || site === 'none';
  else if (origin) ok = origin === APP_ORIGIN || origin.replace(/^https?:\/\//, '') === req.get('host');
  if (!ok) return res.status(403).json({ error: 'Request from another website refused' });
  next();
}

/** Gate for parent-only endpoints. */
function requireParent(req, res, next) {
  if (req.member.role !== 'parent') {
    return res.status(403).json({ error: 'Parents only' });
  }
  next();
}

module.exports = { identify, sameSiteWrites, requireParent };
