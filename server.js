/**
 * server.js — Chore Board entrypoint.
 */

'use strict';

const { PORT, APP_URL, signInProblem, mediaProblem } = require('./src/config');

if (signInProblem() || mediaProblem()) {
  console.error(`[startup] FATAL: ${signInProblem() || mediaProblem()}`);
  process.exit(1);
}

process.on('uncaughtException', (err) => {
  console.error('[startup] UNCAUGHT EXCEPTION:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[startup] UNHANDLED REJECTION:', reason);
});

const { migrate } = require('./src/db');

/** Migrate before serving, waiting a little for a database that is still starting. */
async function start(attempt = 1) {
  try {
    for (const name of await migrate()) console.log(`[db] applied ${name}`);
  } catch (err) {
    const starting = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', '57P03'].includes(err.code);
    if (!starting || attempt >= 15) {
      console.error('[startup] FATAL: could not prepare the database:', err);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return start(attempt + 1);
  }
  require('./src/app').listen(PORT, () => {
    console.log(`[chore-board] listening on :${PORT} (${APP_URL})`);
  });
}

start();
