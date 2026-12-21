/**
 * signin.js — signed-out screens (sign in, create a household, accept an
 * invite, reset a password) and the parent's link dialogs. Uses the helpers
 * from app.js, which is loaded after this file and calls boot().
 */

'use strict';

// Links carry their token after "#", which browsers never send to a server.
function linkToken() {
  const match = location.hash.match(/^#(invite|reset|pair)=([\w-]+)$/);
  return match ? { kind: match[1], token: match[2] } : null;
}

window.addEventListener('hashchange', () => { if (linkToken()) location.reload(); });

const SIGN_IN_ERRORS = {
  cancelled: 'Sign-in was cancelled.',
  no_email: 'The provider did not share a verified email address, so an account could not be made.',
  email_taken: 'That email already has an account here. Sign in the way you did before, then connect this provider from your profile.',
  already_connected: 'That account is already connected to someone, or you already connected one.',
  failed: 'Sign-in did not work. Please try again.',
};

// A "#sign-in-error=…" left by the single sign-on round trip: shown once.
function takeSignInError() {
  const code = location.hash.match(/^#sign-in-error=(\w+)$/)?.[1];
  if (!code) return null;
  history.replaceState(null, '', location.pathname);
  return SIGN_IN_ERRORS[code] || SIGN_IN_ERRORS.failed;
}

let notice = null;

async function boot() {
  notice = takeSignInError();
  const link = linkToken();
  try {
    if (link) return await showLink(link);
    await refresh();
    if (notice) toast(notice);
  } catch (err) {
    if (err.status === 401) return; // api() already showed the sign-in screen
    if (err.status === 403) return showNoHousehold(await api('/api/auth/state'));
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
const nameField = (value = '') => field('Your name', 'name', 'text', `maxlength="60" autocomplete="name" value="${esc(value)}"`);
const emailField = () => field('Email', 'email', 'email', 'autocomplete="username"');
const newPasswordField = () =>
  field('Password (at least 10 characters)', 'password', 'password', 'minlength="10" maxlength="200" autocomplete="new-password"');

/** A signed-out form that posts its fields and reloads on success. */
function showForm({ title, intro = '', fields, button, path, extra = {}, footer = '', onDone = restart }) {
  showScreen(`
    <h2>${title}</h2>${intro}
    <form>${fields}
      <p class="error" role="alert">${esc(notice || '')}</p>
      <button type="submit" class="btn">${button}</button>
    </form>${footer}`);
  notice = null;
  const form = $('main form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      await api(path, { method: 'POST', body: { ...Object.fromEntries(new FormData(form)), ...extra } });
      onDone();
    } catch (err) {
      $('.error', form).textContent = err.message;
      submit.disabled = false;
    }
  });
}

/** Off to the single sign-on provider; `connect` adds it to the signed-in account. */
async function goToProvider(connect = false) {
  try {
    const { url } = await api('/api/auth/oidc/start', { method: 'POST', body: { connect } });
    location.assign(url);
  } catch (err) {
    toast(err.message);
  }
}

const providerButton = (state, label = 'Continue with') =>
  state.oidc ? `<button type="button" class="btn" data-provider>${label} ${esc(state.oidc.name)}</button>` : '';

let signInShown = false;

async function showSignIn() {
  if (signInShown) return;
  signInShown = true;
  signInScreen(await api('/api/auth/state').catch(() => ({ local: true })));
}

function signInScreen(state) {
  const canCreate = state.local && state.canCreateHousehold;
  if (state.local) {
    showForm({
      title: 'Sign in',
      intro: providerButton(state) + (state.oidc ? '<p class="or">or with an email and password</p>' : ''),
      fields: emailField() + field('Password', 'password', 'password', 'autocomplete="current-password"'),
      button: 'Sign in',
      path: '/api/auth/login',
      footer: `${canCreate ? '<button type="button" class="btn ghost" id="toSignUp">Create a household</button>' : ''}
        <p>Forgot your password? Ask a parent or the household owner for a reset link.</p>`,
    });
  } else {
    showScreen(`<h2>Sign in</h2>${providerButton(state)}<p class="error">${esc(notice || '')}</p>`);
    notice = null;
  }
  $('[data-provider]')?.addEventListener('click', () => goToProvider());
  $('#toSignUp')?.addEventListener('click', () => signUpForm(state));
}

const householdFields = () =>
  field('Household name', 'householdName', 'text', 'maxlength="60" placeholder="The Smiths"')
  + field('Currency symbol', 'currency', 'text', 'maxlength="5" value="$"');
const browserZone = () => ({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

function signUpForm(state) {
  showForm({
    title: 'Create a household',
    fields: field('Household name', 'householdName', 'text', 'maxlength="60" placeholder="The Smiths"')
      + nameField() + emailField() + newPasswordField()
      + field('Currency symbol', 'currency', 'text', 'maxlength="5" value="$"'),
    button: 'Create household',
    path: '/api/auth/signup',
    extra: browserZone(),
    footer: '<button type="button" class="btn ghost" id="toSignIn">I already have an account</button>',
  });
  $('#toSignIn').addEventListener('click', () => signInScreen(state));
}

async function showLink({ kind, token }) {
  const state = await api('/api/auth/state');
  let info;
  try {
    info = await api(`/api/auth/${kind}`, { method: 'POST', body: { token } });
  } catch (err) {
    return showMessage(err.message, { label: 'Continue', run: restart });
  }
  if (kind === 'pair') return pairScreen(token, info, state);
  if (kind === 'invite' && state.signedIn) {
    if (state.hasHousehold) {
      return showMessage('You are already signed in. To use this invite, sign out first, then open the link again.',
        { label: 'Sign out', run: signOut });
    }
    return joinForm(token, info.profile);
  }
  if (kind === 'invite') {
    // After single sign-on the browser comes back here without the link, so keep it.
    sessionStorage.setItem('cb-invite', token);
    const heading = info.profile
      ? `<p>You’ve been invited to take over ${esc(info.profile)}’s profile in ${esc(info.household)}, with everything already earned.</p>`
      : `<p>You’ve been invited to join ${esc(info.household)} as a ${info.role}.</p>`;
    if (!state.local) {
      showScreen(`<h2>Join ${esc(info.household)}</h2>${heading}${providerButton(state, 'Continue with')}`);
      $('[data-provider]').addEventListener('click', () => goToProvider());
      return;
    }
    showForm({
      title: `Join ${esc(info.household)}`,
      intro: heading + providerButton(state) + (state.oidc ? '<p class="or">or make an account with a password</p>' : ''),
      fields: (info.profile ? '' : nameField()) + emailField() + newPasswordField(),
      button: 'Join',
      path: '/api/auth/invite/accept',
      extra: { token },
    });
    $('[data-provider]')?.addEventListener('click', () => goToProvider());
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

/** Signed in through a provider, with an invite link: choose a display name (or take over a profile) and join. */
function joinForm(token, profile) {
  showForm({
    title: profile ? `Take over ${esc(profile)}’s profile` : 'Join the household',
    fields: profile ? '' : nameField(),
    button: 'Join',
    path: '/api/auth/invite/join',
    extra: { token },
    onDone: () => { sessionStorage.removeItem('cb-invite'); restart(); },
  });
}

/** Signed in but in no household: join with a saved invite, create one, or ask for a link. */
async function showNoHousehold(state) {
  const token = sessionStorage.getItem('cb-invite');
  if (token) {
    try {
      const info = await api('/api/auth/invite', { method: 'POST', body: { token } });
      return joinForm(token, info.profile);
    } catch {
      sessionStorage.removeItem('cb-invite'); // used up or expired
    }
  }
  if (state.canCreateHousehold) {
    return showForm({
      title: 'Create your household',
      fields: householdFields() + nameField(),
      button: 'Create household',
      path: '/api/auth/household',
      extra: browserZone(),
      footer: '<p>Joining someone else’s household instead? Open the invite link they sent you.</p>',
    });
  }
  showMessage('You are signed in, but not in a household yet. Open the invite link a parent sent you, or ask them for one.',
    { label: 'Sign out', run: signOut });
}

function showMessage(text, action) {
  showScreen(`<p>${esc(text)}</p><button type="button" class="btn">${action.label}</button>`);
  $('main .btn').addEventListener('click', action.run);
}

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch (err) {
    return toast(err.message);
  }
  location.reload(); // keeps an invite link in the address, to use next
}

// ─── Sign-in methods ─────────────────────────────────────────────────────────

async function methodsModal() {
  const state = await api('/api/auth/state');
  const row = (label, on, action) => `
    <div class="row-card"><div class="grow"><div class="t">${label}</div></div>
      ${on ? '<span class="role-chip parent">connected</span>' : action}</div>`;
  const root = openModal(`
    <h2>🔑 Sign-in methods</h2>
    ${state.oidc ? row(esc(state.oidc.name), state.connected.oidc,
      '<button type="button" class="btn small" data-connect>Connect</button>') : ''}
    ${state.local ? row('Email and password', state.connected.password,
      '<button type="button" class="btn small" data-password>Set a password</button>') : ''}
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Close</button></div>`);
  $('[data-connect]', root)?.addEventListener('click', () => goToProvider(true));
  $('[data-password]', root)?.addEventListener('click', passwordModal);
}

function passwordModal() {
  openModal(`
    <h2>Set a password</h2>
    <p>You will be able to sign in with ${esc(S.me.member.email)} and this password.</p>
    <form>${newPasswordField()}
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Save</button>
      </div>
    </form>`, async (form) => {
    try {
      await api('/api/auth/password', { method: 'POST', body: { password: form.password.value } });
      closeModal();
      toast('Password saved');
    } catch (err) {
      toast(err.message);
    }
  });
}

// ─── Links a parent hands out ────────────────────────────────────────────────

// Mirrors mayReset() on the server.
function mayReset(member) {
  const me = S.me.member;
  if (!member.has_password || member.id === me.id || member.is_owner || me.role !== 'parent') return false;
  return member.role === 'kid' || S.me.household.isOwner;
}

function linkModal(title, explain, url, qr = '') {
  const root = openModal(`
    <h2>${title}</h2>
    <p>${explain}</p>
    ${qr ? `<div class="qr">${qr}</div>` : ''}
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
