/**
 * route.js — async handlers for account routes: refusals become JSON replies,
 * other errors go to the app's error handler, nothing is cached.
 */

'use strict';

module.exports = (fn) => async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    await fn(req, res);
  } catch (err) {
    if (!err.refused) return next(err);
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    res.status(err.status).json({ error: err.message, ...(err.code && { code: err.code }) });
  }
};
