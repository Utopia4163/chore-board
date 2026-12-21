/**
 * kids.js — kid profiles, paired devices, PINs and kid mode (parent-side
 * dialogs and the kid-mode banner). Uses the helpers from app.js and signin.js.
 */

'use strict';

const inKidMode = () => Boolean(S.me.session?.acting);
const isDevice = () => S.me.session?.kind === 'device';
// Only a person on their own sign-in can sign out or change how they sign in.
const ownSignIn = () => !inKidMode() && !isDevice();

const pinField = (label, name = 'pin') => `
  <div class="field"><label>${label}</label>
    <input type="password" name="${name}" required inputmode="numeric" pattern="[0-9]{4,8}" maxlength="8" autocomplete="off"></div>`;

/** A dialog that asks for a PIN, then runs `submit(pin)`; errors stay in the dialog. */
function pinModal({ title, intro = '', button = 'OK', submit }) {
  openModal(`
    <h2>${title}</h2>${intro}
    <form>${pinField('PIN (4 to 8 digits)')}
      <p class="error" role="alert"></p>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">${button}</button>
      </div>
    </form>`, async (form) => {
    try {
      await submit(form.pin.value);
      closeModal();
    } catch (err) {
      $('.error', form).textContent = err.message;
    }
  });
  $('#modalRoot input')?.focus();
}

// ─── Kid mode ────────────────────────────────────────────────────────────────

function renderKidBanner() {
  const el = $('#kidBanner');
  el.hidden = !inKidMode();
  if (!inKidMode()) return;
  el.innerHTML = `🧒 Kid mode <button type="button" class="btn small ghost" data-action="kid-back">Parent PIN to leave</button>`;
}

function leaveKidMode() {
  pinModal({
    title: '🔒 Parent PIN',
    intro: '<p>Enter your parent PIN to leave kid mode.</p>',
    button: 'Leave kid mode',
    submit: async (pin) => { await api('/api/session/back', { method: 'POST', body: { pin } }); await refresh(); },
  });
}

function kidModeModal() {
  const kids = S.members.filter((m) => m.role === 'kid');
  const root = openModal(`
    <h2>🧒 Kid mode</h2>
    <p>Hand the device over as one of your kids. Only your parent PIN brings it back.</p>
    ${kids.length ? kids.map((k) => `
      <button type="button" class="btn ghost wide" data-kid="${k.id}">${esc(k.avatar)} ${esc(k.name)}${k.has_pin ? ' 🔒' : ''}</button>`).join('')
      : '<p>No kids yet. Add one in the Family tab.</p>'}
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Cancel</button></div>`);
  root.querySelectorAll('[data-kid]').forEach((b) => b.addEventListener('click', () => switchToKid(Number(b.dataset.kid))));
}

async function switchToKid(memberId, pin) {
  try {
    await api('/api/session/switch', { method: 'POST', body: { memberId, pin } });
    closeModal();
    await refresh();
  } catch (err) {
    if (err.code === 'pin_needed') {
      return setPinModal({ mine: true, intro: '<p>Before handing a device to a kid, choose a parent PIN. It is how you get back in.</p>',
        done: () => switchToKid(memberId) });
    }
    if (err.code === 'kid_pin') {
      const kid = S.members.find((m) => m.id === memberId);
      return pinModal({ title: `${esc(kid.name)}’s PIN`, submit: (value) => switchToKid(memberId, value).then(() => { if (!inKidMode()) throw new Error('Wrong PIN'); }) });
    }
    toast(err.message);
  }
}

// ─── PINs ────────────────────────────────────────────────────────────────────

/** Set the parent's own PIN (`mine`) or a kid's. */
function setPinModal({ mine = false, member, intro = '', done = () => refresh() }) {
  pinModal({
    title: mine ? '🔒 Parent PIN' : `🔒 PIN for ${esc(member.name)}`,
    intro: intro || (mine ? '<p>This PIN lets you leave kid mode.</p>'
      : '<p>With a PIN, only they can pick their profile on a shared device.</p>'),
    button: 'Save PIN',
    submit: async (pin) => {
      await api(mine ? '/api/me/pin' : `/api/members/${member.id}/pin`, { method: 'PUT', body: { pin } });
      toast('PIN saved');
      await done();
    },
  });
}

// ─── Per-member access: devices, links, PIN ──────────────────────────────────

function accessModal(member) {
  const root = openModal(`
    <h2>${esc(member.avatar)} ${esc(member.name)}</h2>
    <button type="button" class="btn wide" data-pair>📱 Pair a device</button>
    <p class="hint">Gives their own phone or tablet access, with no password. Valid for 15 minutes, once.</p>
    ${member.has_password || member.email ? '' : `
      <button type="button" class="btn ghost wide" data-link>🔗 Link their own account</button>
      <p class="hint">They sign in with their own email, or Google, and keep everything they’ve earned.</p>`}
    ${member.role === 'kid' ? `
      <button type="button" class="btn ghost wide" data-pin>🔒 ${member.has_pin ? 'Change' : 'Set'} PIN</button>
      ${member.has_pin ? '<button type="button" class="btn ghost wide" data-nopin>Remove PIN</button>' : ''}
      <p class="hint">A PIN stops others picking this profile on a shared device.</p>` : ''}
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>Close</button></div>`);
  $('[data-pair]', root).addEventListener('click', () => pairModal(member));
  $('[data-link]', root)?.addEventListener('click', () => profileLink(member));
  $('[data-pin]', root)?.addEventListener('click', () => setPinModal({ member }));
  $('[data-nopin]', root)?.addEventListener('click', async () => {
    await act(api(`/api/members/${member.id}/pin`, { method: 'DELETE' }), 'PIN removed');
    closeModal();
  });
}

async function profileLink(member) {
  try {
    const made = await api(`/api/members/${member.id}/invite`, { method: 'POST' });
    linkModal('🔗 Account link', `For ${esc(member.name)}. It works once, for 7 days.`, made.url);
  } catch (err) {
    toast(err.message);
  }
}

async function pairModal(member) {
  try {
    const made = await api(`/api/members/${member.id}/pair`, { method: 'POST' });
    linkModal(`📱 Pair ${esc(member.name)}’s device`,
      'Scan this on their device, or send them the link. It works once, for 15 minutes.', made.url, made.qr);
  } catch (err) {
    toast(err.message);
  }
}

function addKidModal() {
  openModal(`
    <h2>➕ Add a kid</h2>
    <form>
      <div class="field"><label>Name</label><input type="text" name="name" required maxlength="60"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Add</button>
      </div>
    </form>`, (form) => {
    const name = form.name.value;
    closeModal();
    act(api('/api/members', { method: 'POST', body: { name } }), `${name} added`);
  });
}

// ─── Devices ─────────────────────────────────────────────────────────────────

function renderDevices() {
  if (!S.devices?.length) return '';
  return `<div class="section-label">📱 Paired devices</div>` + S.devices.map((d) => `
    <div class="row-card"><span class="em">${esc(d.member_avatar)}</span>
      <div class="grow"><div class="t">${esc(d.label || 'Device')} · ${esc(d.member_name)}</div>
        <div class="s">paired ${ago(d.created_at)} · last used ${ago(d.last_seen_at)}</div></div>
      <button class="btn ghost small" data-action="device-rm" data-device="${esc(d.id)}">Remove</button></div>`).join('');
}

// ─── Pairing a device (the page a kid's device opens) ────────────────────────

async function pairScreen(token, info, state) {
  showForm({
    title: `Set up this device for ${esc(info.name)}`,
    intro: `<p>This will let ${esc(info.name)} use the ${esc(info.household)} chore board on this device without a password.</p>
      ${state.signedIn ? '<p class="error">Someone is signed in on this browser. Pairing replaces that.</p>' : ''}`,
    fields: field('Name this device', 'label', 'text', 'maxlength="40" value="My device"'),
    button: 'Set up this device',
    path: '/api/auth/pair/accept',
    extra: { token },
  });
}
