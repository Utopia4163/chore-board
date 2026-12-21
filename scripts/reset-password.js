/**
 * Print a one-time password reset link for a household owner.
 *
 *   node scripts/reset-password.js [email]
 */

'use strict';

require('../src/config');
const { close } = require('../src/db');
const { createOwnerReset } = require('../src/accounts');

(async () => {
  const result = await createOwnerReset(process.argv[2]);
  if (result.url) {
    console.log(`Reset link for ${result.email} (works once, for 24 hours):\n${result.url}`);
  } else {
    console.error(result.owners.length
      ? `Say which owner:\n${result.owners.map((e) => `  ${e}`).join('\n')}`
      : 'No household owner with a password' + (process.argv[2] ? ' and that email.' : '.'));
    process.exitCode = 1;
  }
})()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(close);
