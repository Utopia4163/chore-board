/**
 * privacy.js — the privacy and terms page, when the operator has set one.
 *
 * PRIVACY_FILE points at a Markdown file. Its version is a hash of its text, so
 * any edit asks parents to accept again. Unset = no page and no acceptance step.
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { query } = require('./db');

let cached = { path: null, mtime: 0, value: null };

/** { version, html } for the configured page, or null. Re-read when the file changes. */
function current() {
  const file = (process.env.PRIVACY_FILE || '').trim();
  if (!file) return null;
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (cached.path !== file || cached.mtime !== stat.mtimeMs) {
    const text = fs.readFileSync(file, 'utf8');
    cached = {
      path: file, mtime: stat.mtimeMs,
      value: { version: crypto.createHash('sha256').update(text).digest('hex').slice(0, 12), html: render(text), title: titleOf(text) },
    };
  }
  return cached.value;
}

const titleOf = (text) => (/^#\s+(.+)$/m.exec(text)?.[1] || 'Privacy and terms').trim().slice(0, 100);

const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inline = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

/** A small Markdown subset: #, ##, ### headings, "- " lists, paragraphs, **bold**. Everything else is plain text. */
function render(text) {
  const out = [];
  let list = false;
  let para = [];
  const flush = () => { if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`); para = []; };
  const closeList = () => { if (list) { out.push('</ul>'); list = false; } };
  for (const raw of text.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { flush(); closeList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); }
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { flush(); if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(m[1])}</li>`); }
    else if (!line.trim()) { flush(); closeList(); }
    else { closeList(); para.push(line.trim()); }
  }
  flush(); closeList();
  return out.join('\n');
}

const truthy = (v) => v === true || /^(on|true|yes|1)$/i.test(String(v ?? ''));

async function hasAccepted(userId, version) {
  const { rows } = await query('SELECT version FROM privacy_acceptances WHERE user_id = $1', [userId]);
  return rows[0]?.version === version;
}

async function record(client, userId, version) {
  await client.query(
    `INSERT INTO privacy_acceptances (user_id, version, accepted_at) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET version = $2, accepted_at = $3`, [userId, version, Date.now()]);
}

module.exports = { current, render, truthy, hasAccepted, record };
