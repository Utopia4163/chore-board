/**
 * media.js — where uploaded files live. Callers say which household and which
 * file; the driver (local disk or S3) is chosen by MEDIA_DRIVER.
 *
 * Failures to delete are logged, never thrown: a leftover file is better than
 * a failed request after the database has already committed.
 */

'use strict';

const path = require('path');
const { mediaSettings } = require('./config');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');

let current;
function driver() {
  if (!current) {
    const settings = mediaSettings();
    current = settings.driver === 's3'
      ? require('./media-s3')(settings.s3)
      : require('./media-local')(MEDIA_DIR);
  }
  return current;
}

/** { size, stream(start, end) } for a stored file, or null. */
const openMedia = (householdId, filename) => driver().open(keyOf(householdId, filename));

const keyOf = (householdId, filename) => `${householdId}/${filename}`;

const putMedia = (householdId, filename, body, mime) => driver().put(keyOf(householdId, filename), body, mime);
const copyMedia = (householdId, from, to) => driver().copy(keyOf(householdId, from), keyOf(householdId, to));

function unlinkMedia(householdId, filename) {
  return driver().remove(keyOf(householdId, filename)).catch((err) => {
    console.error(`[media] could not delete ${keyOf(householdId, filename)}: ${err.message}`);
  });
}

/** Delete all of a household's files (already listed from the database). */
async function dropHouseholdMedia(householdId, filenames) {
  await Promise.all(filenames.map((f) => unlinkMedia(householdId, f)));
  await driver().removeFolder(String(householdId)).catch(() => {});
}

/** "bytes=a-b" → [start, end], null for no range, or false when it cannot be met. */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start; let end;
  if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; } else {
    start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start >= size || start > end ? false : [start, end];
}

/**
 * Send a stored file with Range support, so video scrubs. Call it as
 * `res.later((real) => sendMedia(...))` inside a handled route.
 */
async function sendMedia(req, res, householdId, filename, { mime, cache }) {
  try {
    const file = await driver().open(keyOf(householdId, filename));
    if (!file) return res.status(404).json({ error: 'No such media' });
    const range = parseRange(req.headers.range, file.size);
    if (range === false) return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
    const [start, end] = range || [0, file.size - 1];
    res.status(range ? 206 : 200);
    res.set({
      'Content-Type': mime, 'Content-Length': String(file.size ? end - start + 1 : 0), 'Accept-Ranges': 'bytes',
      'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${file.size}` }),
    });
    if (!file.size) return res.end();
    const stream = await file.stream(start, end);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy?.());
    stream.pipe(res);
  } catch (err) {
    console.error(`[media] could not read ${keyOf(householdId, filename)}: ${err.message}`);
    if (!res.headersSent) res.status(502).json({ error: 'Could not read the file' });
    else res.destroy();
  }
}

module.exports = { MEDIA_DIR, openMedia, putMedia, copyMedia, unlinkMedia, dropHouseholdMedia, sendMedia, keyOf };
