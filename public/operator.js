/**
 * operator.js — the operator page: household links, the household list
 * (names, counts and sizes only), suspend and delete.
 */

'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const day = (t) => new Date(t).toLocaleDateString();
const mb = (b) => (b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3500);
}

async function call(path, method = 'GET', body) {
  const res = await fetch(`/api/operator${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

async function load() {
  let households; let links;
  try {
    [{ households }, { links }] = await Promise.all([call('/households'), call('/links')]);
  } catch (err) {
    $('#op').innerHTML = err.status === 404
      ? '<p>This page is not available. Sign in with an operator account first.</p><a class="btn" href="/">Go to the app</a>'
      : `<p class="error">${esc(err.message)}</p>`;
    return;
  }
  $('#op').innerHTML = `
    <section class="op-card">
      <h2>Household links</h2>
      <p>Invite a family by email. The link creates one household, only for that address, and expires after 7 days. Send it yourself.</p>
      <form id="newLink"><div class="field"><label>Their email</label><input name="email" type="email" required maxlength="254"></div>
        <div class="field"><label>Note (for you)</label><input name="note" maxlength="80" placeholder="For the Pats"></div>
        <button class="btn" type="submit">Make invitation</button></form>
      <div id="fresh"></div>
      ${links.length ? links.map((l) => `<div class="row-card"><div class="grow"><div class="t">${esc([l.email, l.note].filter(Boolean).join(' · ') || 'No note')}</div>
        <div class="s">expires ${day(l.expiresAt)}</div></div><button class="btn ghost small" data-cancel="${l.id}">Cancel</button></div>`).join('')
    : '<p class="hint">No unused links.</p>'}
    </section>
    <section class="op-card">
      <h2>Households (${households.length})</h2>
      <p class="hint">Names, counts and sizes only. Contents are never shown here.</p>
      ${households.map((h) => `<div class="row-card op-household${h.suspended ? ' suspended' : ''}">
        <div class="grow"><div class="t">${esc(h.name)} ${h.suspended ? '<span class="role-chip kid">suspended</span>' : ''}</div>
          <div class="s">${esc(h.ownerEmail || 'no owner')} · ${h.members} member${h.members === 1 ? '' : 's'} · ${mb(h.storageBytes)}
            · created ${day(h.createdAt)} · active ${day(h.lastActivity)}</div></div>
        <button class="btn ghost small" data-suspend="${h.id}" data-on="${h.suspended ? 0 : 1}">${h.suspended ? 'Lift suspension' : 'Suspend'}</button>
        <button class="btn danger small" data-delete="${h.id}" data-name="${esc(h.name)}">Delete</button></div>`).join('')}
    </section>`;

  $('#newLink').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const email = e.target.email.value.trim();
      const { url, emailed } = await call('/links', 'POST', { email, note: e.target.note.value });
      const mail = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Your Chore Board invitation')}`
        + `&body=${encodeURIComponent(`Open this link to set up your household (it works once, for 7 days):\n\n${url}`)}`;
      await load();
      const status = emailed === true ? `<p>Invitation emailed to ${esc(email)}.</p>`
        : emailed === false ? '<p class="error">The email could not be sent. Send the link yourself.</p>' : '';
      $('#fresh').innerHTML = `${status}<div class="field"><label>Send this link (shown once)</label><input readonly value="${esc(url)}"></div><a class="btn" href="${esc(mail)}">✉️ Write the email</a>`;
      $('#fresh input').select();
    } catch (err) { toast(err.message); }
  });
  document.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    try { await call(`/links/${b.dataset.cancel}`, 'DELETE'); await load(); } catch (err) { toast(err.message); }
  }));
  document.querySelectorAll('[data-suspend]').forEach((b) => b.addEventListener('click', async () => {
    const on = b.dataset.on === '1';
    if (on && !confirm('Suspend this household? Everyone in it is signed out and locked out. The owner can still download an export.')) return;
    try { await call(`/households/${b.dataset.suspend}/${on ? 'suspend' : 'unsuspend'}`, 'POST'); await load(); } catch (err) { toast(err.message); }
  }));
  document.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', async () => {
    const typed = prompt(`Delete "${b.dataset.name}" and everything in it? This cannot be undone.\nType the household name to confirm:`);
    if (typed === null) return;
    try { await call(`/households/${b.dataset.delete}`, 'DELETE', { confirm: typed }); toast('Deleted'); await load(); } catch (err) { toast(err.message); }
  }));
}

load();
