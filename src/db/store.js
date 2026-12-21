/**
 * store.js — data access for ONE household.
 *
 * createStore(client, householdId) returns the queries a request may run. Every
 * statement filters on household_id (row-level security repeats the check).
 * "member" in the API means a membership row.
 */

'use strict';

const crypto = require('crypto');

const MEMBER_SELECT = `
  SELECT m.id, u.email, m.name, m.avatar, m.role, m.is_owner, m.created_at,
         u.has_password, p.member_id IS NOT NULL AS has_pin
    FROM memberships m LEFT JOIN users u ON u.id = m.user_id
    LEFT JOIN member_pins p ON p.member_id = m.id`;

const CHORE_SELECT = `
  SELECT c.*,
         cb.name AS claimed_by_name, cb.avatar AS claimed_by_avatar,
         cr.name AS created_by_name
    FROM chores c
    LEFT JOIN memberships cb ON cb.id = c.claimed_by
    LEFT JOIN memberships cr ON cr.id = c.created_by`;

const HABIT_SELECT = `
  SELECT h.*, m.name AS member_name, m.avatar AS member_avatar
    FROM habits h JOIN memberships m ON m.id = h.member_id`;

const REDEMPTION_SELECT = `
  SELECT r.*, m.name AS member_name, m.avatar AS member_avatar
    FROM redemptions r JOIN memberships m ON m.id = r.member_id`;

const now = () => Date.now();
const strip = (row) => {
  if (!row) return row;
  const { household_id: _hidden, ...rest } = row;
  return rest;
};

/** Ids come from URLs and bodies; anything not a positive int4 matches nothing. */
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : 0;
};

function createStore(client, hid) {
  const all = async (sql, params = []) => (await client.query(sql, params)).rows.map(strip);
  const one = async (sql, params = []) => (await all(sql, params))[0];

  /** UPDATE <table> SET <fields> for a row of this household. Keys are ours, never the caller's. */
  const update = (table, id, fields) => {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
    return client.query(`UPDATE ${table} SET ${sets} WHERE household_id = $1 AND id = $2`,
      [hid, toId(id), ...keys.map((k) => fields[k])]);
  };

  // ─── Household ─────────────────────────────────────────────────────────────

  /** A household nothing has happened in: only its owner, no jobs, money, requests, streaks or files. */
  async function isEmpty() {
    const n = async (table) => Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE household_id = $1`, [hid])).n);
    return (await n('memberships')) === 1 && (await n('chores')) === 0 && (await n('ledger')) === 0
      && (await n('redemptions')) === 0 && (await n('habits')) === 0 && (await n('chore_media')) === 0;
  }

  const getHousehold = () => one('SELECT name, currency, time_zone, share_links, suspended_at, created_at, last_export_at, export_snooze_until FROM households WHERE id = $1', [hid]);

  async function updateHousehold(fields) {
    const keys = Object.keys(fields);
    await client.query(`UPDATE households SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [hid, ...keys.map((k) => fields[k])]);
    return getHousehold();
  }

  // ─── Members ───────────────────────────────────────────────────────────────

  const getMemberById = (id) => one(`${MEMBER_SELECT} WHERE m.household_id = $1 AND m.id = $2 AND m.removed_at IS NULL`, [hid, toId(id)]);

  const parentCount = async () =>
    (await one("SELECT COUNT(*) AS n FROM memberships WHERE household_id = $1 AND role = 'parent' AND removed_at IS NULL", [hid])).n;

  const isOwner = async (id) =>
    Boolean((await one('SELECT is_owner FROM memberships WHERE household_id = $1 AND id = $2', [hid, toId(id)]))?.is_owner);

  async function updateMemberProfile(id, { name, avatar }) {
    await update('memberships', id, { name, avatar });
    return getMemberById(id);
  }

  /** A kid with no account: parents add them, and may later link an account or pair devices. */
  async function createProfile({ name, avatar }) {
    const { rows } = await client.query(
      `INSERT INTO memberships (household_id, name, avatar, role, created_at) VALUES ($1, $2, $3, 'kid', $4) RETURNING id`,
      [hid, name, avatar, Date.now()]);
    return getMemberById(rows[0].id);
  }

  /**
   * End a member's place in the household but keep their history. Jobs they
   * were working on or had finished go back on the board, their streaks end and
   * their pending reward requests are declined. With `former`, the record also
   * loses their name ("Former member"). Returns media files to delete.
   */
  async function removeMember(id, { former = false, decidedBy } = {}) {
    const mid = toId(id);
    if (await isOwner(mid)) throw new Error('the owner cannot be removed');
    const files = [];
    const jobs = await all(
      "SELECT id, checklist, self_reported FROM chores WHERE household_id = $1 AND claimed_by = $2 AND status IN ('claimed', 'done')",
      [hid, mid]);
    for (const job of jobs) {
      if (job.self_reported) { // an unreviewed claim of work nobody assigned
        files.push(...await deleteChore(job.id));
        continue;
      }
      files.push(...await deleteChoreProof(job.id));
      let checklist = job.checklist;
      try { checklist = JSON.stringify(JSON.parse(job.checklist).map((s) => ({ t: s.t, d: 0 }))); } catch { /* none or unreadable */ }
      await update('chores', job.id, { status: 'open', claimed_by: null, claimed_at: null, review_note: null, checklist });
    }
    for (const r of await all("SELECT id FROM redemptions WHERE household_id = $1 AND member_id = $2 AND status = 'pending'", [hid, mid])) {
      await declineRedemption(r.id, decidedBy ?? mid, 'Member removed');
    }
    await client.query('DELETE FROM habits WHERE household_id = $1 AND member_id = $2', [hid, mid]);
    await update('memberships', mid, {
      removed_at: Date.now(), user_id: null, ...(former && { name: 'Former member', avatar: '🙂' }),
    });
    return files;
  }

  /** Hand ownership to another parent. */
  async function transferOwnership(fromId, toMemberId) {
    await update('memberships', fromId, { is_owner: false });
    await update('memberships', toMemberId, { is_owner: true });
  }

  async function setMemberRole(id, role) {
    await update('memberships', id, { role });
    return getMemberById(id);
  }

  async function balances(memberId) {
    const row = await one(`
      SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'money'), 0)::bigint  AS money,
             COALESCE(SUM(amount) FILTER (WHERE kind = 'points'), 0)::bigint AS points
        FROM ledger WHERE household_id = $1 AND member_id = $2`, [hid, toId(memberId)]);
    return { moneyCents: row.money, points: row.points };
  }

  async function listMembers() {
    const members = await all(`${MEMBER_SELECT} WHERE m.household_id = $1 AND m.removed_at IS NULL ORDER BY m.created_at, m.id`, [hid]);
    const out = [];
    for (const m of members) {
      const done = await one(
        "SELECT COUNT(*) AS n FROM chores WHERE household_id = $1 AND claimed_by = $2 AND status = 'approved'",
        [hid, m.id]);
      out.push({ ...m, ...await balances(m.id), choresDone: done.n });
    }
    return out;
  }

  // ─── Chore media ───────────────────────────────────────────────────────────

  const listChoreMedia = (choreId, role = null) => all(
    `SELECT * FROM chore_media WHERE household_id = $1 AND chore_id = $2
       AND ($3::text IS NULL OR role = $3) ORDER BY id`, [hid, toId(choreId), role]);

  const mediaBytes = async () =>
    Number((await one('SELECT COALESCE(SUM(size), 0) AS n FROM chore_media WHERE household_id = $1', [hid])).n);
  const getChoreMedia = (id) => one('SELECT * FROM chore_media WHERE household_id = $1 AND id = $2', [hid, toId(id)]);

  async function addChoreMedia({ choreId, role = 'post', kind, mime, filename, size }) {
    return one(`
      INSERT INTO chore_media (household_id, chore_id, role, kind, mime, filename, size, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [hid, toId(choreId), role, kind, mime, filename, size, now()]);
  }

  /** Delete all PROOF attachments of a chore; returns filenames to unlink. */
  async function deleteChoreProof(choreId) {
    const rows = await all(
      "DELETE FROM chore_media WHERE household_id = $1 AND chore_id = $2 AND role = 'proof' RETURNING filename",
      [hid, toId(choreId)]);
    return rows.map((r) => r.filename);
  }

  const deleteChoreMedia = (id) =>
    client.query('DELETE FROM chore_media WHERE household_id = $1 AND id = $2', [hid, toId(id)]);

  // ─── Chores ────────────────────────────────────────────────────────────────

  const publicMedia = (m) => ({ id: m.id, role: m.role, kind: m.kind, mime: m.mime });

  async function listChores() {
    const chores = await all(`${CHORE_SELECT} WHERE c.household_id = $1
      ORDER BY CASE c.status WHEN 'done' THEN 0 WHEN 'claimed' THEN 1 WHEN 'open' THEN 2 ELSE 3 END,
               c.created_at DESC, c.id DESC`, [hid]);
    const media = await all('SELECT * FROM chore_media WHERE household_id = $1 ORDER BY id', [hid]);
    return chores.map((c) => ({ ...c, media: media.filter((m) => m.chore_id === c.id).map(publicMedia) }));
  }

  async function getChore(id) {
    const chore = await one(`${CHORE_SELECT} WHERE c.household_id = $1 AND c.id = $2`, [hid, toId(id)]);
    if (!chore) return chore;
    return { ...chore, media: (await listChoreMedia(chore.id)).map(publicMedia) };
  }

  async function createChore({
    title, description, rewardType, rewardAmount, needsSupervision, proofRequired,
    checklist = null, limitHours = null, dueAt = null, createdBy,
    assignTo = null, selfReported = false,
  }) {
    const t = now();
    // Assigning at posting time auto-claims (skips the open board); a
    // self-report starts straight at 'done', claimed by whoever logged it.
    const status = selfReported ? 'done' : (assignTo ? 'claimed' : 'open');
    const claimedBy = selfReported ? createdBy : assignTo;
    const claimedAt = (selfReported || assignTo) ? t : null;
    const doneAt = selfReported ? t : null;
    const row = await one(`
      INSERT INTO chores (household_id, title, description, reward_type, reward_amount, needs_supervision, proof_required, checklist, limit_hours, due_at, self_reported, status, claimed_by, claimed_at, done_at, created_by, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [hid, title, description, rewardType, rewardAmount, needsSupervision ? 1 : 0, proofRequired ? 1 : 0,
       checklist, limitHours, dueAt, selfReported ? 1 : 0, status, claimedBy, claimedAt, doneAt, createdBy, t]);
    return getChore(row.id);
  }

  async function updateChore(id, { title, description, rewardType, rewardAmount, needsSupervision, proofRequired, checklist = null, limitHours = null, dueAt = null }) {
    await update('chores', id, {
      title, description, reward_type: rewardType, reward_amount: rewardAmount,
      needs_supervision: needsSupervision ? 1 : 0, proof_required: proofRequired ? 1 : 0,
      checklist, limit_hours: limitHours, due_at: dueAt,
    });
    return getChore(id);
  }

  /** Deletes the chore + its media rows; returns the media filenames to unlink. */
  async function deleteChore(id) {
    const files = (await listChoreMedia(id)).map((r) => r.filename);
    // Ledger rows outlive the job.
    await client.query('UPDATE ledger SET chore_id = NULL WHERE household_id = $1 AND chore_id = $2', [hid, toId(id)]);
    await client.query('DELETE FROM chores WHERE household_id = $1 AND id = $2', [hid, toId(id)]);
    return files;
  }

  async function setChoreStatus(id, fields) {
    await update('chores', id, fields);
    return getChore(id);
  }

  /** Flip to approved and credit the ledger. `amount` overrides the paid amount
      (defaults to any "ask for more", else the posted reward). */
  async function approveChore(choreId, approverId, { amount, note } = {}) {
    const chore = await getChore(choreId);
    const paid = Number.isFinite(amount) ? Math.round(amount) : (chore.requested_reward_amount ?? chore.reward_amount);
    await update('chores', chore.id, {
      status: 'approved', approved_at: now(), review_note: null, reward_amount: paid,
      requested_reward_type: null, requested_reward_amount: null, reward_request_note: null,
      note: note || null, note_by: note ? approverId : null, note_at: note ? now() : null,
    });
    await addLedgerEntry({
      memberId: chore.claimed_by, choreId: chore.id, kind: chore.reward_type, amount: paid,
      note: `Chore: ${chore.title}`,
    });
    return getChore(chore.id);
  }

  // ─── Share tokens (capability URLs for the public share page) ─────────────

  /** Mint the chore's share token on first use; stable afterwards. */
  async function ensureShareToken(id) {
    const row = await one('SELECT share_token FROM chores WHERE household_id = $1 AND id = $2', [hid, toId(id)]);
    if (!row) return null;
    if (row.share_token) return row.share_token;
    const token = crypto.randomBytes(12).toString('base64url'); // 16 url-safe chars
    await update('chores', id, { share_token: token });
    return token;
  }

  async function getChoreByToken(token) {
    const row = await one('SELECT id FROM chores WHERE household_id = $1 AND share_token = $2', [hid, token]);
    return row ? getChore(row.id) : null;
  }

  // ─── Habits (streaks) ──────────────────────────────────────────────────────

  const listHabits = () => all(`${HABIT_SELECT} WHERE h.household_id = $1 ORDER BY h.created_at, h.id`, [hid]);
  const getHabit = (id) => one(`${HABIT_SELECT} WHERE h.household_id = $1 AND h.id = $2`, [hid, toId(id)]);

  async function createHabit({ title, memberId, targetDays, rewardPoints, createdBy }) {
    const row = await one(`
      INSERT INTO habits (household_id, title, member_id, target_days, reward_points, created_by, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [hid, title, memberId, targetDays, rewardPoints, createdBy, now()]);
    return getHabit(row.id);
  }

  async function updateHabit(id, fields) {
    await update('habits', id, fields);
    return getHabit(id);
  }

  const deleteHabit = (id) => client.query('DELETE FROM habits WHERE household_id = $1 AND id = $2', [hid, toId(id)]);

  /** Credit the points, bump completions/best, and start the next cycle at 0
      (today stays checked). */
  async function completeHabitCycle(habitId, todayStr) {
    const h = await getHabit(habitId);
    await update('habits', h.id, {
      streak_count: 0, last_checkin: todayStr, voided_on: null,
      best_streak: Math.max(h.best_streak, h.target_days), completions: h.completions + 1,
    });
    await addLedgerEntry({
      memberId: h.member_id, kind: 'points', amount: h.reward_points,
      note: `Streak: ${h.title} (${h.target_days} days!)`,
    });
    return getHabit(h.id);
  }

  // ─── Ledger / payouts ──────────────────────────────────────────────────────

  const listLedger = (memberId) => all(`
    SELECT l.*, c.title AS chore_title
      FROM ledger l LEFT JOIN chores c ON c.id = l.chore_id
     WHERE l.household_id = $1 AND l.member_id = $2
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT 200`, [hid, toId(memberId)]);

  function addLedgerEntry({ memberId, choreId = null, kind, amount, note }) {
    return one(`
      INSERT INTO ledger (household_id, member_id, chore_id, kind, amount, note, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [hid, memberId, choreId, kind, amount, note, now()]);
  }

  // ─── Redemptions ───────────────────────────────────────────────────────────

  function listRedemptions(memberId = null) {
    if (memberId) {
      return all(`${REDEMPTION_SELECT} WHERE r.household_id = $1 AND r.member_id = $2
        ORDER BY r.created_at DESC, r.id DESC LIMIT 100`, [hid, toId(memberId)]);
    }
    return all(`${REDEMPTION_SELECT} WHERE r.household_id = $1
      ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC LIMIT 100`, [hid]);
  }

  const getRedemption = (id) => one('SELECT * FROM redemptions WHERE household_id = $1 AND id = $2', [hid, toId(id)]);

  function createRedemption({ memberId, points, wish }) {
    return one(`
      INSERT INTO redemptions (household_id, member_id, points, wish, created_at)
      VALUES ($1, $2, $3, $4, $5) RETURNING *`, [hid, memberId, points, wish, now()]);
  }

  async function decide(id, status, deciderId, note) {
    await update('redemptions', id, { status, decided_by: deciderId, decided_at: now(), decision_note: note });
    return getRedemption(id);
  }

  /** Flip to approved and debit the points. */
  async function approveRedemption(id, deciderId, note = null) {
    const r = await getRedemption(id);
    const decided = await decide(r.id, 'approved', deciderId, note);
    await addLedgerEntry({
      memberId: r.member_id, kind: 'points', amount: -r.points, note: `Redeemed: ${r.wish || 'reward'}`,
    });
    return decided;
  }

  const declineRedemption = (id, deciderId, note = null) => decide(id, 'declined', deciderId, note);

  async function pendingCounts() {
    return one(`
      SELECT (SELECT COUNT(*) FROM chores      WHERE household_id = $1 AND status = 'done')    AS chores,
             (SELECT COUNT(*) FROM redemptions WHERE household_id = $1 AND status = 'pending') AS redemptions,
             (SELECT COUNT(*) FROM habits      WHERE household_id = $1 AND state = 'pending')  AS forgiveness`,
      [hid]);
  }

  return {
    getHousehold, updateHousehold,
    isEmpty, getMemberById, parentCount, isOwner, updateMemberProfile, createProfile, removeMember, transferOwnership, setMemberRole, listMembers, balances,
    listChores, getChore, createChore, updateChore, deleteChore, setChoreStatus, approveChore,
    ensureShareToken, getChoreByToken,
    listChoreMedia, mediaBytes, getChoreMedia, addChoreMedia, deleteChoreMedia, deleteChoreProof,
    listHabits, getHabit, createHabit, updateHabit, deleteHabit, completeHabitCycle,
    listLedger, addLedgerEntry,
    listRedemptions, getRedemption, createRedemption, approveRedemption, declineRedemption,
    pendingCounts,
  };
}

module.exports = { createStore };
