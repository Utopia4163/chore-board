/**
 * backup.js — the owner's export, the monthly reminder, and importing an
 * export into a new household. Uses helpers from app.js.
 */

'use strict';

// A banner on the board, owners only, when it has been about a month.
function exportReminderHtml() {
  if (!S.me.household.exportReminder) return '';
  return `<div class="backup-notice">
    <span>💾 It has been a while since you saved a copy of ${esc(S.me.household.name)}. Download an export and keep it somewhere safe.</span>
    <a class="btn small" href="/api/household/export" download data-action="export-done">Download</a>
    <button type="button" class="btn ghost small" data-action="export-later">Later</button>
  </div>`;
}

// The download itself is a plain link; refresh afterwards so the banner goes.
function exportDone() { setTimeout(() => refresh().catch(() => {}), 2500); }

async function exportLater() {
  try { await api('/api/household/export-reminder/snooze', { method: 'POST' }); } catch (err) { return toast(err.message); }
  await refresh();
}

/** Backup buttons for the Household settings dialog. */
function backupButtonsHtml() {
  const h = S.me.household;
  return `<a class="btn ghost wide" href="/api/household/export" download data-action="export-done">⬇️ Download an export</a>
    ${h.canImport ? '<button type="button" class="btn ghost wide" data-action="import-backup">⬆️ Import an export</button>' : ''}`;
}

async function uploadArchive(file) {
  const res = await fetch('/api/household/import/upload', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return api('/api/household/import/preview', { method: 'POST', body: { id: data.id } });
}

function importModal() {
  dangerModal({
    title: 'Import an export',
    intro: `<p>Choose a Chore Board export (a .zip file). It goes into this household, which is new and empty. Nothing is added until you confirm.</p>`,
    fields: '<div class="field"><label>Export file</label><input type="file" name="file" accept=".zip,application/zip" required></div>',
    button: 'Check the file',
    submit: async (form) => {
      const view = await uploadArchive(form.file.files[0]);
      confirmImport(view);
    },
  });
}

function confirmImport(view) {
  const c = view.counts;
  const when = view.exportedAt ? new Date(view.exportedAt).toLocaleDateString() : 'an unknown date';
  dangerModal({
    title: `Import “${esc(view.household)}”?`,
    intro: `<p>Exported ${esc(when)}: ${c.members} people, ${c.jobs} jobs, ${c.photosAndVideos} photos and videos, ${c.habits} streaks.</p>
      <p>This household takes the export’s name, currency and time zone, and cannot be undone. Everyone else comes in as a profile with no sign-in:
      afterwards invite each person from the Family tab, and pair each kid’s device.</p>`,
    fields: `<div class="field"><label>Which parent are you?</label>
      <select name="parent">${view.parents.map((p) => `<option value="${p.ref}">${esc(p.avatar)} ${esc(p.name)}</option>`).join('')}</select></div>
      <p class="hint">Your own sign-in stays yours. This person’s history becomes yours.</p>`,
    button: 'Import',
    submit: async (form) => {
      await api('/api/household/import', { method: 'POST', body: { id: view.id, parent: Number(form.parent.value) } });
      closeModal();
      toast('Imported');
      location.reload();
    },
  });
}
