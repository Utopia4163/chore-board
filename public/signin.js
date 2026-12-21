/**
 * signin.js — signed-out screens (sign in, create a household, accept an
 * invite, reset a password) and the parent's link dialogs. Uses the helpers
 * from app.js, which is loaded after this file and calls boot().
 */

'use strict';

// Links carry their token after "#", which browsers never send to a server.
function linkToken() {
  const match = location.hash.match(/^#(invite|reset)=([\w-]+)$/);
  return match ? { kind: match[1], token: match[2] } : null;
}

window.addEventListener('hashchange', () => { if (linkToken()) location.reload(); });

async function boot() {
  const link = linkToken();
  try {
    if (link) return await showLink(link);
    await refresh();
  } catch (err) {
    if (err.status === 401) return; // api() already showed the sign-in screen
    if (err.status === 403) return showNoHousehold(err.message);
    showScreen(`<div class="empty"><span class="big">😵</span>Couldn’t load the board: ${esc(err.message)}</div>`);
  }
}

// Start again from a clean address once signed in or out.
function restart() {
  history.replaceState(null, '', location.pathname);
  location.reload();
}

function showScreen(html) {
  document.body.classList.add('signed-out');
  closeModal();
  $('main').innerHTML = `<div class="signin">${html}</div>`;
}

const field = (label, name, type, extra = '') => `
  <div class="field"><label>${label}</label><input type="${type}" name="${name}" required ${extra}></div>`;
const nameField = () => field('Your name', 'name', 'text', 'maxlength="60" autocomplete="name"');
const emailField = () => field('Email', 'email', 'email', 'autocomplete="username"');
const newPasswordField = () =>
  field('Password (at least 10 characters)', 'password', 'password', 'minlength="10" maxlength="200" autocomplete="new-password"');

/** A signed-out form that posts its fields and reloads on success. */
function showForm({ title, intro = '', fields, button, path, extra = {}, footer = '' }) {
  showScreen(`
    <h2>${title}</h2>${intro}
    <form>${fields}
      <p class="error" role="alert"></p>
      <button type="submit" class="btn">${button}</button>
    </form>${footer}`);
  const form = $('main form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      await api(path, { method: 'POST', body: { ...Object.fromEntries(new FormData(form)), ...extra } });
      restart();
    } catch (err) {
      $('.error', form).textContent = err.message;
      submit.disabled = false;
    }
  });
}

let signInShown = false;

async function showSignIn() {
  if (signInShown) return;
  signInShown = true;
  const state = await api('/api/auth/state').catch(() => ({}));
  signInForm(state.canCreateHousehold);
}

function signInForm(canCreate) {
  showForm({
    title: 'Sign in',
    fields: emailField() + field('Password', 'password', 'password', 'autocomplete="current-password"'),
    button: 'Sign in',
    path: '/api/auth/login',
    footer: `${canCreate ? '<button type="button" class="btn ghost" id="toSignUp">Create a household</button>' : ''}
      <p>Forgot your password? Ask a parent or the household owner for a reset link.</p>`,
  });
  $('#toSignUp')?.addEventListener('click', () => signUpForm(canCreate));
}

function signUpForm(canCreate) {
  showForm({
    title: 'Create a household',
    fields: field('Household name', 'householdName', 'text', 'maxlength="60" placeholder="The Smiths"')
      + nameField() + emailField() + newPasswordField()
      + field('Currency symbol', 'currency', 'text', 'maxlength="5" value="$"'),
    button: 'Create household',
    path: '/api/auth/signup',
    extra: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    footer: '<button type="button" class="btn ghost" id="toSignIn">I already have an account</button>',
  });
  $('#toSignIn').addEventListener('click', () => signInForm(canCreate));
}

async function showLink({ kind, token }) {
  const state = await api('/api/auth/state');
  if (kind === 'invite' && state.signedIn) {
    return showMessage('You are already signed in. To use this invite, sign out first, then open the link again.',
      { label: 'Sign out', run: signOut });
  }
  let info;
  try {
    info = await api(`/api/auth/${kind}`, { method: 'POST', body: { token } });
  } catch (err) {
    return showMessage(err.message, { label: 'Continue', run: restart });
  }
  if (kind === 'invite') {
    showForm({
      title: `Join ${esc(info.household)}`,
      intro: `<p>You’ve been invited as a ${info.role}.</p>`,
      fields: nameField() + emailField() + newPasswordField(),
      button: 'Join',
      path: '/api/auth/invite/accept',
      extra: { token },
    });
  } else {
    showForm({
      title: 'Choose a new password',
      intro: `<p>For ${esc(info.email)}</p>`,
      fields: newPasswordField(),
      button: 'Save password',
      path: '/api/auth/reset/complete',
      extra: { token },
    });
  }
}

function showMessage(text, action) {
  showScreen(`<p>${esc(text)}</p><button type="button" class="btn">${action.label}</button>`);
  $('main .btn').addEventListener('click', action.run);
}

const showNoHousehold = (text) => showMessage(text, { label: 'Sign out', run: signOut });

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch (err) {
    return toast(err.message);
  }
  location.reload(); // keeps an invite link in the address, to use next
}

// ─── Links a parent hands out ────────────────────────────────────────────────

// Mirrors mayReset() on the server.
function mayReset(member) {
  const me = S.me.member;
  if (!member.has_account || member.id === me.id || member.is_owner || me.role !== 'parent') return false;
  return member.role === 'kid' || S.me.household.isOwner;
}

function linkModal(title, explain, url) {
  const root = openModal(`
    <h2>${title}</h2>
    <p>${explain}</p>
    <div class="field"><input type="text" readonly value="${esc(url)}"></div>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>Done</button>
      <button type="button" class="btn" data-copy>${navigator.share ? 'Send' : 'Copy'}</button>
    </div>`);
  $('[data-copy]', root).addEventListener('click', async () => {
    try {
      if (navigator.share) return await navigator.share({ url });
      await navigator.clipboard.writeText(url);
      toast('Copied');
    } catch (err) {
      if (err.name === 'AbortError') return;
      $('input', root).select(); // no clipboard on plain http: copy by hand
    }
  });
}

function inviteModal() {
  openModal(`
    <h2>➕ Invite someone</h2>
    <form>
      <div class="field"><label>They join as</label>
        <select name="role"><option value="kid">Kid</option>
          ${S.me.household.isOwner ? '<option value="parent">Parent</option>' : ''}</select></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Make link</button>
      </div>
    </form>`, async (form) => {
    try {
      const made = await api('/api/invites', { method: 'POST', body: { role: form.role.value } });
      linkModal('➕ Invite link', `For one ${made.role}. It works once, for 7 days.`, made.url);
    } catch (err) {
      toast(err.message);
    }
  });
}

async function createResetLink(member) {
  try {
    const made = await api(`/api/members/${member.id}/reset-link`, { method: 'POST' });
    linkModal('🔑 Password reset', `Give this to ${esc(member.name)}. It works once, for 24 hours.`, made.url);
  } catch (err) {
    toast(err.message);
  }
}
