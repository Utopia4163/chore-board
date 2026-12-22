/**
 * mail.js — optional outgoing e-mail through an HTTP mail API: a POST of
 * { from, to, subject, text, reply_to } with a bearer token. Off unless
 * MAIL_API_URL and MAIL_FROM are set.
 */

'use strict';

const TIMEOUT_MS = 15_000;

const settings = () => ({
  url: (process.env.MAIL_API_URL || '').trim(),
  token: (process.env.MAIL_API_TOKEN || '').trim(),
  from: (process.env.MAIL_FROM || '').trim(),
  replyTo: (process.env.MAIL_REPLY_TO || '').trim(),
});

const mailConfigured = () => Boolean(settings().url && settings().from);

/** True when the mail service accepted the message. Never throws. */
async function sendMail({ to, subject, text }) {
  const { url, token, from, replyTo } = settings();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ from, to, subject, text, ...(replyTo && { reply_to: replyTo }) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // The body may name addresses or keys, so only the status is logged.
    if (!res.ok) console.warn(`[mail] the mail service answered ${res.status}`);
    return res.ok;
  } catch (err) {
    console.warn('[mail] could not reach the mail service:', err.name);
    return false;
  }
}

module.exports = { mailConfigured, sendMail };
