/**
 * handle.js — run a route inside one household transaction.
 *
 * The route gets (req, res, db, after). `res` only records the reply; it is sent
 * once the transaction has committed, so a client is never told something
 * succeeded that was then rolled back. `after.commit(fn)` / `after.rollback(fn)`
 * are for file changes that must follow the database.
 */

'use strict';

const { inHousehold } = require('./db');

function recorder() {
  const calls = [];
  const res = {};
  for (const name of ['status', 'set', 'json', 'send', 'sendFile', 'end']) {
    res[name] = (...args) => { calls.push([name, args]); return res; };
  }
  // Run once the transaction has committed, with the real response (for streaming a file).
  res.later = (fn) => { calls.push(['later', [fn]]); return res; };
  res.replay = (real) => { for (const [name, args] of calls) (name === 'later' ? args[0](real) : real[name](...args)); };
  return res;
}

/** `lock` defaults to true for anything that isn't a read. */
function handle(route, { lock, household = (req) => req.householdId } = {}) {
  return async (req, res, next) => {
    const reply = recorder();
    const onCommit = [];
    const onRollback = [];
    const after = { commit: (fn) => onCommit.push(fn), rollback: (fn) => onRollback.push(fn) };
    try {
      const hid = await household(req);
      if (hid) {
        await inHousehold(hid, { lock: lock ?? req.method !== 'GET' }, (db) => route(req, reply, db, after));
      } else {
        await route(req, reply, null, after);
      }
    } catch (err) {
      onRollback.forEach((fn) => fn());
      return next(err);
    }
    onCommit.forEach((fn) => fn());
    reply.replay(res);
  };
}

module.exports = { handle };
