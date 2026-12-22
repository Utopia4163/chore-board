/**
 * app.js — the Express app: public share pages, JSON API and the static PWA.
 */

'use strict';

require('./config');

const express = require('express');
const path = require('path');

const { identify, sameSiteWrites } = require('./auth');
const limits = require('./ratelimit');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const app = express();
app.disable('x-powered-by');
// How many proxies sit in front decides which address is the client's (TRUST_PROXY).
app.set('trust proxy', limits.trustProxySetting());
// Counted before anything is read from the request.
app.use('/api', limits.apiLimits);
// Postgres text cannot hold NUL characters, so drop them on the way in.
const noNul = (_key, value) => (typeof value === 'string' ? value.replaceAll('\u0000', '') : value);
app.use(express.json({ limit: '256kb', reviver: noNul }));

// Says the process is up. Deliberately does not touch the database.
app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'chore-board' }));

// Public share pages (no sign-in)
app.use('/share', limits.shareLimits, require('./routes/share'));

app.use('/api', sameSiteWrites);
app.use('/api/auth', require('./routes/signin'));
app.use('/api/operator', require('./routes/operator'));

app.use('/api', identify);
app.use('/api', require('./routes/links')); // /api/invites, /api/members/:id/reset-link
app.use('/api', require('./routes/kidmode'));
app.use('/api/me', require('./routes/me'));
app.use('/api/household', require('./routes/household'));
app.use('/api/members', require('./routes/members'));
app.use('/api/chores', require('./routes/chores'));
app.use('/api/habits', require('./routes/habits'));
app.use('/api', require('./routes/rewards')); // /api/ledger, /api/redemptions, /api/payouts

function sendShell(_req, res) {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'), { cacheControl: false });
}

app.get(['/', '/index.html'], sendShell);
app.get('/privacy', (_req, res) => {
  const page = require('./privacy').current();
  if (!page) return res.status(404).send('Not found');
  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title.replace(/[<>&"]/g, '')}</title><link rel="stylesheet" href="/styles.css"></head>
<body class="privacy-page"><main class="privacy-text">${page.html}<p><a href="/">Back to the app</a></p></main></body></html>`);
});
app.get('/operator', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'operator.html'), { cacheControl: false });
});

app.get('/sw.js', (_req, res) => {
  res.set('Cache-Control', 'no-store'); // browsers re-check the worker themselves
  res.sendFile(path.join(PUBLIC_DIR, 'sw.js'), { cacheControl: false });
});

// no-cache = always revalidate, so nobody is left on a stale app.js after an upgrade.
// private = a CDN must not store it, or rewrite the browser's lifetime for it
// (Cloudflare turns a bare no-cache on a .js file into four hours).
app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders: (res) => res.set('Cache-Control', 'private, no-cache'),
}));

// SPA-ish fallback: any other non-API GET returns the shell.
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  sendShell(req, res);
});

// Anything thrown lands here. Client errors keep their status; details of the
// rest stay in the log.
app.use((err, _req, res, _next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('[error]', err);
  res.status(status).json({ error: status === 500 ? 'Something went wrong' : 'Bad request' });
});

module.exports = app;
