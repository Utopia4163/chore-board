/**
 * db.js — better-sqlite3 singleton + all data access for Chore Board.
 *
 * DB file lives in DATA_DIR (default ./data). Schema is applied idempotently
 * from schema.sql at first open. Balances are always derived from the ledger,
 * never stored, so they can't drift.
 */

'use strict';

const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'chore-board.db');
const MEDIA_DIR = path.join(DATA_DIR, 'media');

let db = null;

function getDb() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  // Migration: databases created before share tokens lack the column
  // (CREATE TABLE IF NOT EXISTS won't add it), so ALTER, then index.
  const choreCols = db.prepare('PRAGMA table_info(chores)').all().map((c) => c.name);
  if (!choreCols.includes('share_token')) db.exec('ALTER TABLE chores ADD COLUMN share_token TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_chores_share_token ON chores(share_token)');
  if (!choreCols.includes('limit_hours')) db.exec('ALTER TABLE chores ADD COLUMN limit_hours REAL');
  if (!choreCols.includes('due_at')) db.exec('ALTER TABLE chores ADD COLUMN due_at INTEGER');
  if (!choreCols.includes('proof_required')) db.exec('ALTER TABLE chores ADD COLUMN proof_required INTEGER NOT NULL DEFAULT 0');
  if (!choreCols.includes('checklist')) db.exec('ALTER TABLE chores ADD COLUMN checklist TEXT');
  if (!choreCols.includes('self_reported')) db.exec('ALTER TABLE chores ADD COLUMN self_reported INTEGER NOT NULL DEFAULT 0');
  if (!choreCols.includes('requested_reward_type')) db.exec('ALTER TABLE chores ADD COLUMN requested_reward_type TEXT');
  if (!choreCols.includes('requested_reward_amount')) db.exec('ALTER TABLE chores ADD COLUMN requested_reward_amount INTEGER');
  if (!choreCols.includes('reward_request_note')) db.exec('ALTER TABLE chores ADD COLUMN reward_request_note TEXT');
  if (!choreCols.includes('note')) db.exec('ALTER TABLE chores ADD COLUMN note TEXT');
  if (!choreCols.includes('note_by')) db.exec('ALTER TABLE chores ADD COLUMN note_by INTEGER REFERENCES members(id)');
  if (!choreCols.includes('note_at')) db.exec('ALTER TABLE chores ADD COLUMN note_at INTEGER');
  const mediaCols = db.prepare('PRAGMA table_info(chore_media)').all().map((c) => c.name);
  if (!mediaCols.includes('role')) db.exec("ALTER TABLE chore_media ADD COLUMN role TEXT NOT NULL DEFAULT 'post'");
  const redemptionCols = db.prepare('PRAGMA table_info(redemptions)').all().map((c) => c.name);
  if (!redemptionCols.includes('decision_note')) db.exec('ALTER TABLE redemptions ADD COLUMN decision_note TEXT');
  const habitCols = db.prepare('PRAGMA table_info(habits)').all().map((c) => c.name);
  if (!habitCols.includes('decision_note')) db.exec('ALTER TABLE habits ADD COLUMN decision_note TEXT');
  return db;
}

const now = () => Date.now();

// ─── Members ─────────────────────────────────────────────────────────────────

function getMemberByEmail(email) {
  return getDb().prepare('SELECT * FROM members WHERE email = ?').get(email);
}

function getMemberById(id) {
  return getDb().prepare('SELECT * FROM members WHERE id = ?').get(id);
}

function createMember({ email, name, role }) {
  const info = getDb()
    .prepare('INSERT INTO members (email, name, role, created_at) VALUES (?, ?, ?, ?)')
    .run(email, name, role, now());
  return getMemberById(info.lastInsertRowid);
}

function memberCount() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM members').get().n;
}

function parentCount() {
  return getDb().prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'parent'").get().n;
}

function updateMemberProfile(id, { name, avatar }) {
  getDb().prepare('UPDATE members SET name = ?, avatar = ? WHERE id = ?').run(name, avatar, id);
  return getMemberById(id);
}

function setMemberRole(id, role) {
  getDb().prepare('UPDATE members SET role = ? WHERE id = ?').run(role, id);
  return getMemberById(id);
}

function balance(memberId, kind) {
  return getDb()
    .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM ledger WHERE member_id = ? AND kind = ?')
    .get(memberId, kind).total;
}

function balances(memberId) {
  return { moneyCents: balance(memberId, 'money'), points: balance(memberId, 'points') };
}

function listMembers() {
  const rows = getDb().prepare('SELECT * FROM members ORDER BY created_at ASC').all();
  const doneCount = getDb().prepare(
    "SELECT COUNT(*) AS n FROM chores WHERE claimed_by = ? AND status = 'approved'"
  );
  return rows.map((m) => ({
    ...m,
    ...balances(m.id),
    choresDone: doneCount.get(m.id).n,
  }));
}

// ─── Chores ──────────────────────────────────────────────────────────────────

const CHORE_SELECT = `
  SELECT c.*,
         cb.name  AS claimed_by_name,  cb.avatar AS claimed_by_avatar,
         cr.name  AS created_by_name
    FROM chores c
    LEFT JOIN members cb ON cb.id = c.claimed_by
    LEFT JOIN members cr ON cr.id = c.created_by
`;

function listChores() {
  return getDb().prepare(`${CHORE_SELECT}
    ORDER BY CASE c.status WHEN 'done' THEN 0 WHEN 'claimed' THEN 1 WHEN 'open' THEN 2 ELSE 3 END,
             c.created_at DESC`).all().map(withMedia);
}

function getChore(id) {
  return withMedia(getDb().prepare(`${CHORE_SELECT} WHERE c.id = ?`).get(id));
}

function createChore({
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
  const info = getDb().prepare(`
    INSERT INTO chores (title, description, reward_type, reward_amount, needs_supervision, proof_required, checklist, limit_hours, due_at, self_reported, status, claimed_by, claimed_at, done_at, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(title, description, rewardType, rewardAmount, needsSupervision ? 1 : 0, proofRequired ? 1 : 0,
         checklist, limitHours, dueAt, selfReported ? 1 : 0, status, claimedBy, claimedAt, doneAt, createdBy, t);
  return getChore(info.lastInsertRowid);
}

function updateChore(id, { title, description, rewardType, rewardAmount, needsSupervision, proofRequired, checklist = null, limitHours = null, dueAt = null }) {
  getDb().prepare(`
    UPDATE chores SET title = ?, description = ?, reward_type = ?, reward_amount = ?, needs_supervision = ?,
                      proof_required = ?, checklist = ?, limit_hours = ?, due_at = ?
    WHERE id = ?`)
    .run(title, description, rewardType, rewardAmount, needsSupervision ? 1 : 0, proofRequired ? 1 : 0, checklist, limitHours, dueAt, id);
  return getChore(id);
}

/** Deletes the chore + its media rows; returns the media filenames so the
    caller can unlink them from MEDIA_DIR. */
function deleteChore(id) {
  const files = getDb().prepare('SELECT filename FROM chore_media WHERE chore_id = ?').all(id)
    .map((r) => r.filename);
  getDb().prepare('DELETE FROM chore_media WHERE chore_id = ?').run(id);
  // Ledger rows keep their chore_id reference-free after delete.
  getDb().prepare('UPDATE ledger SET chore_id = NULL WHERE chore_id = ?').run(id);
  getDb().prepare('DELETE FROM chores WHERE id = ?').run(id);
  return files;
}

// ─── Share tokens (capability URLs for the public share page) ───────────────

/** Mint the chore's share token on first use; stable afterwards so the link
    keeps working. NULL until someone actually shares → nothing public. */
function ensureShareToken(id) {
  const row = getDb().prepare('SELECT share_token FROM chores WHERE id = ?').get(id);
  if (!row) return null;
  if (row.share_token) return row.share_token;
  const token = crypto.randomBytes(12).toString('base64url'); // 16 url-safe chars
  getDb().prepare('UPDATE chores SET share_token = ? WHERE id = ?').run(token, id);
  return token;
}

function getChoreByToken(token) {
  const row = getDb().prepare('SELECT id FROM chores WHERE share_token = ?').get(token);
  return row ? getChore(row.id) : null;
}

// ─── Chore media ─────────────────────────────────────────────────────────────

function withMedia(chore) {
  if (!chore) return chore;
  return { ...chore, media: listChoreMedia(chore.id).map((m) => ({ id: m.id, role: m.role, kind: m.kind, mime: m.mime })) };
}

function listChoreMedia(choreId, role = null) {
  if (role) return getDb().prepare('SELECT * FROM chore_media WHERE chore_id = ? AND role = ? ORDER BY id').all(choreId, role);
  return getDb().prepare('SELECT * FROM chore_media WHERE chore_id = ? ORDER BY id').all(choreId);
}

function getChoreMedia(id) {
  return getDb().prepare('SELECT * FROM chore_media WHERE id = ?').get(id);
}

function addChoreMedia({ choreId, role = 'post', kind, mime, filename, size }) {
  const info = getDb().prepare(`
    INSERT INTO chore_media (chore_id, role, kind, mime, filename, size, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(choreId, role, kind, mime, filename, size, now());
  return getChoreMedia(info.lastInsertRowid);
}

/** Delete all PROOF attachments of a chore; returns filenames to unlink.
    Used when a job goes back on the board — the next claimer starts clean. */
function deleteChoreProof(choreId) {
  const files = listChoreMedia(choreId, 'proof').map((m) => m.filename);
  getDb().prepare("DELETE FROM chore_media WHERE chore_id = ? AND role = 'proof'").run(choreId);
  return files;
}

function deleteChoreMedia(id) {
  getDb().prepare('DELETE FROM chore_media WHERE id = ?').run(id);
}

function setChoreStatus(id, fields) {
  const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
  getDb().prepare(`UPDATE chores SET ${sets} WHERE id = @id`).run({ ...fields, id });
  return getChore(id);
}

/** Approve inside one transaction: flip status + credit the ledger.
    `amount` overrides the paid amount (defaults to any requested "ask for
    more" from Done, else the posted reward) and becomes the chore's
    recorded reward_amount so the paid figure stays the source of truth. */
const approveChore = (choreId, approverId, { amount, note } = {}) => {
  const d = getDb();
  return d.transaction(() => {
    const chore = getChore(choreId);
    const paid = Number.isFinite(amount) ? Math.round(amount) : (chore.requested_reward_amount ?? chore.reward_amount);
    d.prepare(`UPDATE chores SET status = 'approved', approved_at = ?, review_note = NULL,
               reward_amount = ?, requested_reward_type = NULL, requested_reward_amount = NULL,
               reward_request_note = NULL, note = ?, note_by = ?, note_at = ?
               WHERE id = ?`)
      .run(now(), paid, note || null, note ? approverId : null, note ? now() : null, choreId);
    d.prepare(`INSERT INTO ledger (member_id, chore_id, kind, amount, note, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`)
      .run(chore.claimed_by, choreId, chore.reward_type, paid,
           `Chore: ${chore.title}`, now());
    return getChore(choreId);
  })();
};

// ─── Habits (streaks) ────────────────────────────────────────────────────────

const HABIT_SELECT = `
  SELECT h.*, m.name AS member_name, m.avatar AS member_avatar
    FROM habits h JOIN members m ON m.id = h.member_id
`;

function listHabits() {
  return getDb().prepare(`${HABIT_SELECT} ORDER BY h.created_at ASC`).all();
}

function getHabit(id) {
  return getDb().prepare(`${HABIT_SELECT} WHERE h.id = ?`).get(id);
}

function createHabit({ title, memberId, targetDays, rewardPoints, createdBy }) {
  const info = getDb().prepare(`
    INSERT INTO habits (title, member_id, target_days, reward_points, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(title, memberId, targetDays, rewardPoints, createdBy, now());
  return getHabit(info.lastInsertRowid);
}

function updateHabit(id, fields) {
  const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
  getDb().prepare(`UPDATE habits SET ${sets} WHERE id = @id`).run({ ...fields, id });
  return getHabit(id);
}

function deleteHabit(id) {
  getDb().prepare('DELETE FROM habits WHERE id = ?').run(id);
}

/** Streak-cycle completion inside one transaction: credit the points, bump
    completions/best, and start the next cycle at 0 (today stays checked). */
const completeHabitCycle = (habitId, todayStr) => {
  const d = getDb();
  return d.transaction(() => {
    const h = getHabit(habitId);
    d.prepare(`UPDATE habits SET streak_count = 0, last_checkin = ?, voided_on = NULL,
               best_streak = MAX(best_streak, ?), completions = completions + 1 WHERE id = ?`)
      .run(todayStr, h.target_days, habitId);
    d.prepare(`INSERT INTO ledger (member_id, kind, amount, note, created_at)
               VALUES (?, 'points', ?, ?, ?)`)
      .run(h.member_id, h.reward_points, `Streak: ${h.title} (${h.target_days} days!)`, now());
    return getHabit(habitId);
  })();
};

// ─── Ledger / payouts ────────────────────────────────────────────────────────

function listLedger(memberId) {
  return getDb().prepare(`
    SELECT l.*, c.title AS chore_title
      FROM ledger l LEFT JOIN chores c ON c.id = l.chore_id
     WHERE l.member_id = ?
     ORDER BY l.created_at DESC
     LIMIT 200`).all(memberId);
}

function addLedgerEntry({ memberId, choreId = null, kind, amount, note }) {
  const info = getDb().prepare(`
    INSERT INTO ledger (member_id, chore_id, kind, amount, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(memberId, choreId, kind, amount, note, now());
  return getDb().prepare('SELECT * FROM ledger WHERE id = ?').get(info.lastInsertRowid);
}

// ─── Redemptions ─────────────────────────────────────────────────────────────

function listRedemptions(memberId = null) {
  const base = `
    SELECT r.*, m.name AS member_name, m.avatar AS member_avatar
      FROM redemptions r JOIN members m ON m.id = r.member_id`;
  if (memberId) {
    return getDb().prepare(`${base} WHERE r.member_id = ? ORDER BY r.created_at DESC LIMIT 100`).all(memberId);
  }
  return getDb().prepare(`${base} ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 100`).all();
}

function getRedemption(id) {
  return getDb().prepare('SELECT * FROM redemptions WHERE id = ?').get(id);
}

function createRedemption({ memberId, points, wish }) {
  const info = getDb().prepare(
    'INSERT INTO redemptions (member_id, points, wish, created_at) VALUES (?, ?, ?, ?)')
    .run(memberId, points, wish, now());
  return getRedemption(info.lastInsertRowid);
}

/** Approve inside one transaction: flip status + debit the points. */
const approveRedemption = (id, deciderId, note = null) => {
  const d = getDb();
  return d.transaction(() => {
    const r = getRedemption(id);
    d.prepare(`UPDATE redemptions SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`)
      .run(deciderId, now(), note, id);
    d.prepare(`INSERT INTO ledger (member_id, kind, amount, note, created_at)
               VALUES (?, 'points', ?, ?, ?)`)
      .run(r.member_id, -r.points, `Redeemed: ${r.wish || 'reward'}`, now());
    return getRedemption(id);
  })();
};

function declineRedemption(id, deciderId, note = null) {
  getDb().prepare(`UPDATE redemptions SET status = 'declined', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`)
    .run(deciderId, now(), note, id);
  return getRedemption(id);
}

function pendingCounts() {
  const d = getDb();
  return {
    chores: d.prepare("SELECT COUNT(*) AS n FROM chores WHERE status = 'done'").get().n,
    redemptions: d.prepare("SELECT COUNT(*) AS n FROM redemptions WHERE status = 'pending'").get().n,
    forgiveness: d.prepare("SELECT COUNT(*) AS n FROM habits WHERE state = 'pending'").get().n,
  };
}

module.exports = {
  getDb, MEDIA_DIR,
  getMemberByEmail, getMemberById, createMember, memberCount, parentCount,
  updateMemberProfile, setMemberRole, listMembers, balances,
  listChores, getChore, createChore, updateChore, deleteChore, setChoreStatus, approveChore,
  ensureShareToken, getChoreByToken,
  listChoreMedia, getChoreMedia, addChoreMedia, deleteChoreMedia, deleteChoreProof,
  listHabits, getHabit, createHabit, updateHabit, deleteHabit, completeHabitCycle,
  listLedger, addLedgerEntry,
  listRedemptions, getRedemption, createRedemption, approveRedemption, declineRedemption,
  pendingCounts,
};
