/**
 * auth.js — who is making this request.
 */

'use strict';

const { APP_URL } = require('./config');
const { findMembershipByUser, inHousehold, query } = require('./db');
const { sessionInfo, setActing } = require('./sessions');
const privacy = require('./privacy');

const APP_ORIGIN = new URL(APP_URL).origin;

/**
 * Attach req.householdId, req.member and req.session from the session, or
 * refuse. In kid mode req.member is the kid, so everything downstream treats
 * the request as theirs; req.session.actorId is the parent behind it.
 */
async function identify(req, res, next) {
  try {
    const session = await sessionInfo(req, res);
    if (!session) return res.status(401).json({ error: 'Please sign in' });
    const own = session.memberId
      ? (await query('SELECT id, household_id FROM memberships WHERE id = $1 AND removed_at IS NULL', [session.memberId])).rows[0]
      : await findMembershipByUser(session.userId);
    if (!own) return res.status(403).json({ error: 'You are not in a household. Ask for an invite link.' });
    const household = (await query('SELECT suspended_at FROM households WHERE id = $1', [own.household_id])).rows[0];
    if (household?.suspended_at) {
      // Locked out. The owner may still take their data with them.
      const owner = (await query('SELECT is_owner FROM memberships WHERE id = $1', [own.id])).rows[0]?.is_owner && !session.actingId;
      if (!(owner && req.method === 'GET' && req.path === '/household/export')) {
        return res.status(403).json({
          error: 'This household has been suspended.', code: 'suspended', canExport: Boolean(owner),
        });
      }
    }
    // A parent must have accepted the current privacy and terms (a new version asks again).
    const page = privacy.current();
    if (page && session.userId && !(req.method === 'POST' && req.path === '/me/privacy/accept')) {
      const role = (await query('SELECT role FROM memberships WHERE id = $1', [own.id])).rows[0]?.role;
      if (role === 'parent' && !await privacy.hasAccepted(session.userId, page.version)) {
        return res.status(403).json({ error: 'Please accept the privacy and terms to continue.', code: 'privacy_required' });
      }
    }
    let memberId = own.id;
    if (session.actingId) {
      const kid = (await query("SELECT id FROM memberships WHERE id = $1 AND household_id = $2 AND role = 'kid' AND removed_at IS NULL",
        [session.actingId, own.household_id])).rows[0];
      if (kid) memberId = kid.id; else await setActing(session.hash, null); // the kid is gone or grown up
    }
    req.householdId = own.household_id;
    req.session = { ...session, actorId: own.id, acting: memberId !== own.id };
    req.member = await inHousehold(own.household_id, {}, (db) => db.getMemberById(memberId));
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
