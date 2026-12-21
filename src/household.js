/**
 * household.js — rules for a household's own settings.
 */

'use strict';

/** A short currency symbol or code, without anything that could be markup. */
function cleanCurrency(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^[^<>&"'`\\\p{C}]{1,5}$/u.test(s) ? s : null;
}

/** An IANA time zone name such as "Europe/Paris" (not a bare offset), or null. */
function cleanTimeZone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z]/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** Today's calendar date (YYYY-MM-DD) where the household lives. */
const todayIn = (timeZone) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC' }).format(new Date());

module.exports = { cleanCurrency, cleanTimeZone, todayIn };
