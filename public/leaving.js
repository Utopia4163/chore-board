/**
 * leaving.js — removing members, deleting your account, handing over or
 * deleting a household. Everything here asks twice. Uses helpers from app.js.
 */

'use strict';

const hasPassword = () => Boolean(S.me.member.has_password);
const passwordField = () => hasPassword()
  ? `<div class="field"><label>Your password</label><input type="password" name="password" required autocomplete="current-password"></div>`
  : '';

/** A confirmation dialog: fields, a red button, and errors shown in place. */
function dangerModal({ title, intro, fields = '', button, submit }) {
  openModal(`
    <h2>${title}</h2>${intro}
    <form>${fields}
      <p class="error" role="alert"></p>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn danger">${button}</button>
      </div>
    </form>`, async (form) => {
    const submitButton = form.querySelector('[type=submit]');
    submitButton.disabled = true;
    try {
      await submit(form);
    } catch (err) {
      $('.error', form).textContent = err.message;
      submitButton.disabled = false;
    }
  });
}

/** May the signed-in parent remove this person from the household? */
function mayRemove(member) {
  const me = S.me.member;
  if (member.id === me.id || member.is_owner || me.role !== 'parent' || !ownSignIn()) return false;
  return member.role === 'kid' || S.me.household.isOwner;
}

function removeMemberModal(member) {
  const owed = member.moneyCents > 0 ? `<p class="error">${esc(member.name)} is still owed ${money(member.moneyCents)}. Pay out first: it will not be tracked afterwards.</p>` : '';
  dangerModal({
    title: `Remove ${esc(member.name)}?`,
    intro: `${owed}<p>They lose access and their devices stop working. Jobs and earnings already recorded stay in your history under their name.
      Jobs they were working on or had finished go back on the board, and their streaks and reward requests end.</p>`,
    button: 'Remove',
    submit: async () => {
      await api(`/api/members/${member.id}`, { method: 'DELETE' });
      closeModal();
      toast(`${member.name} removed`);
      await refresh();
    },
  });
}

function deleteAccountModal() {
  dangerModal({
    title: 'Delete my account',
    intro: `<p>This erases your sign-in details and removes you from ${esc(S.me.household.name)}. The household keeps its records,
      with your name replaced by “Former member”. This cannot be undone.</p>`,
    fields: passwordField(),
    button: 'Delete my account',
    submit: async (form) => {
      await api('/api/auth/delete-account', { method: 'POST', body: { password: form.password?.value } });
      restart();
    },
  });
}

function transferModal() {
  const parents = S.members.filter((m) => m.role === 'parent' && m.id !== S.me.member.id && m.email);
  if (!parents.length) return toast('Make another parent with an account first');
  dangerModal({
    title: 'Transfer ownership',
    intro: '<p>The new owner can export, delete and promote or demote people. You stay a parent.</p>',
    fields: `<div class="field"><label>New owner</label>
      <select name="memberId">${parents.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div>${passwordField()}`,
    button: 'Transfer ownership',
    submit: async (form) => {
      await api('/api/household/transfer', { method: 'POST', body: { memberId: Number(form.memberId.value), password: form.password?.value } });
      closeModal();
      toast('Ownership transferred');
      await refresh();
    },
  });
}

function deleteHouseholdModal() {
  const name = S.me.household.name;
  dangerModal({
    title: 'Delete the household',
    intro: `<p>This deletes <b>${esc(name)}</b>: every job, photo, balance and streak, and every share link. There is no backup and no undo.
      People’s own accounts stay, with no household.</p>`,
    fields: `<div class="field"><label>Type the household name to confirm</label>
      <input type="text" name="confirm" required autocomplete="off" placeholder="${esc(name)}"></div>${passwordField()}`,
    button: 'Delete everything',
    submit: async (form) => {
      await api('/api/household', { method: 'DELETE', body: { confirm: form.confirm.value, password: form.password?.value } });
      restart();
    },
  });
}
