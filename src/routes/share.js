/**
 * share.js — PUBLIC share page for a job posting.
 *
 * Mounted WITHOUT the identify middleware: WhatsApp/Telegram/iMessage link
 * crawlers can't sign in, so this is the only way a shared link gets a rich preview.
 * Because it's public, it exposes ONLY the posting itself — title,
 * description, reward, supervision flag, availability — never member names,
 * avatars, or emails.
 *
 * Access control is CAPABILITY-URL based: routes take an unguessable
 * share token (minted by POST /api/chores/:id/share when someone taps Share),
 * never a numeric id — so nothing is enumerable, and a job that was never
 * shared has no public URL at all. Deleting the job kills the link.
 *
 * GET /share/:token             → HTML with Open Graph/Twitter meta + job card
 * GET /share/media/:token/:mid  → an attachment of THAT shared job only
 * GET /share/og-image.png       → fallback preview image (app icon)
 */

'use strict';

const express = require('express');
const path = require('path');
const { householdForShareToken } = require('../db');
const { handle } = require('../handle');
const { sendMedia } = require('../media');
const { APP_URL } = require('../config');


const router = express.Router();

// The token alone decides which household the request may read.
const shared = { household: (req) => householdForShareToken(req.params.token) };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function rewardText(chore, currency) {
  return chore.reward_type === 'money'
    ? `${currency}${(chore.reward_amount / 100).toFixed(2)}`
    : `★${chore.reward_amount} points`;
}

const STATUS_TEXT = {
  open: 'Up for grabs!',
  claimed: 'Someone is on it',
  done: 'Awaiting review',
  approved: 'Already done ✓',
};

router.get('/og-image.png', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, '..', '..', 'public', 'icons', 'icon-512.png'));
});

const TOKEN_PATTERN = '[A-Za-z0-9_-]{12,64}';

// Attachments of a SHARED posting — reachable only through that job's token
// (crawlers fetch og:image unauthenticated, recipients aren't signed in).
router.get(`/media/:token(${TOKEN_PATTERN})/:mid(\\d+)`, handle(async (req, res, db) => {
  const chore = db && await db.getChoreByToken(req.params.token);
  const m = chore && await db.getChoreMedia(req.params.mid);
  // Proof shots are family-only — the public token never reaches them.
  if (!m || m.chore_id !== chore.id || m.role === 'proof') return res.status(404).end();
  res.set('X-Robots-Tag', 'noindex');
  const householdId = await shared.household(req);
  res.later((real) => sendMedia(req, real, householdId, m.filename, { mime: m.mime, cache: 'public, max-age=3600' }));
}, shared));

router.get(`/:token(${TOKEN_PATTERN})`, handle(async (req, res, db) => {
  const chore = db && await db.getChoreByToken(req.params.token);
  res.set('X-Robots-Tag', 'noindex');

  if (!chore) {
    res.status(404).set('Content-Type', 'text/html; charset=utf-8');
    return res.send(pageHtml({
      title: 'Job not found',
      metaTitle: 'Chore Board',
      metaDesc: 'This job posting is gone — it may have been deleted.',
      url: `${APP_URL}/share/`,
      body: `<div class="card"><h1>🕳️ Job not found</h1>
        <p class="desc">This posting was taken down or never existed.</p></div>`,
    }));
  }

  const token = req.params.token;
  const reward = rewardText(chore, (await db.getHousehold()).currency);
  const status = STATUS_TEXT[chore.status] || chore.status;
  const url = `${APP_URL}/share/${token}`;
  const metaTitle = `${chore.title} — earn ${reward}`;
  const metaDesc = [
    chore.status === 'open' ? '📋 Up for grabs on the family chore board!' : `Status: ${status}.`,
    chore.description,
    chore.needs_supervision ? '🧑‍🍳 Needs a grown-up around.' : '',
  ].filter(Boolean).join(' ');

  // A job photo makes a far better WhatsApp preview than the app icon.
  // Only the POSTING's attachments — proof of work stays family-only.
  const media = (chore.media || []).filter((m) => m.role !== 'proof');
  const firstImage = media.find((m) => m.kind === 'image');
  const ogImage = firstImage ? `${APP_URL}/share/media/${token}/${firstImage.id}` : null;

  const mediaHtml = media.map((m) => m.kind === 'image'
    ? `<img class="ph" src="/share/media/${token}/${m.id}" alt="">`
    : `<video class="ph" src="/share/media/${token}/${m.id}" controls playsinline preload="metadata"></video>`
  ).join('');

  res.set('Content-Type', 'text/html; charset=utf-8');
  // Always revalidate: the page shows live status ("Up for grabs" vs "Someone
  // is on it"), so a cached copy misleads whoever opens the link after a claim.
  res.set('Cache-Control', 'no-cache');
  res.send(pageHtml({
    title: `${esc(chore.title)} · Chore Board`,
    metaTitle,
    metaDesc,
    url,
    ogImage,
    body: `
      <div class="card">
        <div class="stub"><span class="amount">${esc(reward)}</span><span class="unit">${chore.reward_type === 'money' ? 'cash' : 'points'}</span></div>
        <span class="badge ${chore.status === 'open' ? 'open' : 'taken'}">${esc(status)}</span>
        <h1>${esc(chore.title)}</h1>
        ${chore.description ? `<p class="desc">${esc(chore.description)}</p>` : ''}
        ${mediaHtml ? `<div class="media">${mediaHtml}</div>` : ''}
        ${chore.needs_supervision ? '<p class="sup">🧑‍🍳 A grown-up must be around for this one</p>' : ''}
        <a class="open" href="/">Open Chore Board →</a>
      </div>`,
  }));
}, shared));

// Anything else under /share (old numeric links, malformed tokens) gets the
// 404 card — never fall through to the SPA shell on this public prefix.
router.get('*', (req, res) => {
  res.status(404).set('Content-Type', 'text/html; charset=utf-8');
  res.set('X-Robots-Tag', 'noindex');
  res.send(pageHtml({
    title: 'Job not found',
    metaTitle: 'Chore Board',
    metaDesc: 'This job posting is gone — it may have been deleted.',
    url: `${APP_URL}/share/`,
    body: `<div class="card"><h1>🕳️ Job not found</h1>
      <p class="desc">This posting was taken down or never existed.</p></div>`,
  }));
});

/** Shared page shell: OG/Twitter meta for crawlers + a ticket-styled card for humans. */
function pageHtml({ title, metaTitle, metaDesc, url, body, ogImage = null }) {
  const image = ogImage || `${APP_URL}/share/og-image.png`;
  // A real job photo gets the big-image card; the square app icon stays a thumbnail.
  const sizeTags = ogImage ? '' : `
<meta property="og:image:width" content="512">
<meta property="og:image:height" content="512">`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${esc(metaDesc)}">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Chore Board">
<meta property="og:title" content="${esc(metaTitle)}">
<meta property="og:description" content="${esc(metaDesc)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(image)}">${sizeTags}
<meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${esc(metaTitle)}">
<meta name="twitter:description" content="${esc(metaDesc)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="icon" href="/icons/icon-192.png">
<style>
  * { box-sizing: border-box; margin: 0; }
  body { font-family: system-ui, sans-serif; background: #f7efe2; color: #3d3428;
         min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  .card { position: relative; background: #fffdf8; border: 2px solid #3d3428; border-radius: 16px;
          box-shadow: 4px 4px 0 #3d3428; padding: 28px 24px; max-width: 420px; width: 100%; }
  .stub { position: absolute; top: -14px; right: 16px; background: #2f7d4f; color: #fff;
          border: 2px solid #3d3428; border-radius: 12px; padding: 6px 14px; text-align: center;
          box-shadow: 3px 3px 0 #3d3428; }
  .stub .amount { display: block; font-size: 20px; font-weight: 800; }
  .stub .unit { display: block; font-size: 11px; opacity: .85; text-transform: uppercase; letter-spacing: .05em; }
  .badge { display: inline-block; font-size: 12px; font-weight: 700; padding: 3px 10px;
           border-radius: 999px; border: 1.5px solid #3d3428; margin-bottom: 12px; }
  .badge.open { background: #ffd84d; }
  .badge.taken { background: #e8e0d2; }
  h1 { font-size: 24px; margin: 4px 60px 10px 0; line-height: 1.2; }
  .desc { color: #6b5f4d; line-height: 1.5; margin-bottom: 10px; white-space: pre-wrap; }
  .media { display: grid; gap: 10px; margin: 12px 0; }
  .media .ph { width: 100%; max-height: 320px; object-fit: cover; border-radius: 10px;
               border: 2px solid #e3d5bf; display: block; }
  .sup { font-size: 14px; font-weight: 600; margin-bottom: 10px; }
  .open { display: inline-block; margin-top: 14px; background: #3d3428; color: #fffdf8;
          text-decoration: none; font-weight: 700; padding: 10px 18px; border-radius: 10px; }
</style>
</head>
<body>${body}</body>
</html>`;
}

module.exports = router;
