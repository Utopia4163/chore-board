/**
 * server.js — Chore Board entrypoint.
 */

'use strict';

const { PORT, APP_URL } = require('./src/config');

process.on('uncaughtException', (err) => {
  console.error('[startup] UNCAUGHT EXCEPTION:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[startup] UNHANDLED REJECTION:', reason);
});

const db = require('./src/db');

// Open the DB eagerly so schema errors surface at boot, not on first request.
try {
  db.getDb();
} catch (err) {
  console.error('[startup] FATAL: could not open database:', err);
  process.exit(1);
}

require('./src/app').listen(PORT, () => {
  console.log(`[chore-board] listening on :${PORT} (${APP_URL})`);
});
