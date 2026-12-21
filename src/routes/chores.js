/**
 * chores.js — the job board lifecycle.
 *
 *   open ── claim ──▶ claimed ── done ──▶ done ── approve ──▶ approved (+ledger)
 *     ▲                 │  ▲                │
 *     └──── unclaim ────┘  └── send back ───┘   approved ── repost ──▶ fresh copy
 *
 * Parents post/edit/delete/approve; anyone in the family can claim. A chore
 * flagged needs_supervision is claimable too — the flag tells the kid a parent
 * must be around while doing it.
 *
 * Checklist: a chore may carry parent-defined steps (chores.checklist JSON
 * [{t,d}]); the claimer toggles them via POST /:id/checklist/:idx and every
 * step must be ticked before done. Ticks reset when the job reopens.
 *
 * Proof of work: a chore with proof_required=1 can't be marked done until the
 * claimer attaches at least one photo/video via POST /:id/proof (chore_media
 * role='proof'). Proof is family-only (share page filters it), is wiped when
 * the job goes back on the board, and doesn't carry over on repost.
 *
 * Optional time limits: limit_hours (relative — clock starts at claim) or
 * due_at (hard stop). Expiry is computed lazily (no cron): once the deadline
 * passes, claim/done/kid-unclaim are refused and a PARENT resolves it via
 * POST /:id/extend (more time) or /:id/unclaim (back on the board, which
 * resets a relative clock).
 *
 * Direct assignment: posting with `assignTo` set skips 'open' entirely —
 * the chore is created already 'claimed' by that member (self included).
 *
 * Self-reported tasks: any member can POST / with `selfReported: true`
 * (skipping the parent-only gate) to log something they already did; it's
 * created straight at 'done', claimed by them, ready for the review queue.
 * Media attaches via the existing POST /:id/proof.
 *
 * Notes + reward asks: claim/done/unclaim/extend/approve all accept an
 * optional `note`, written to the one evolving chores.note field (see
 * noteFields()). At Done time a kid can also send `requestMore: {amount,
 * reason}` to ask for more of the SAME reward currency — kept in
 * requested_reward_*, separate from the posted reward, until approve
 * either pays it, overrides it with a custom `amount`, or leaves it (pays
 * the original) — approveChore() in db/store.js resolves the final paid amount.
 */

'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { handle } = require('../handle');
const { requireParent } = require('../auth');
const { putMedia, copyMedia, unlinkMedia, sendMedia } = require('../media');
const { mediaSettings } = require('../config');

const router = express.Router();

// ─── Media attachments (photos / short videos on a job post) ────────────────
// Uploaded as a raw request body (Content-Type = the file's mime) — no
// multipart dep needed. Files live in DATA_DIR/media, metadata in chore_media.

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};
const MAX_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;  // 10 MB (client downscales first)
const rawMedia = express.raw({ type: ['image/*', 'video/*'], limit: '60mb' });

const MAX_LIMIT_HOURS = 24 * 30; // relative limits go from 1 hour up to 30 days

function validateRewardAmount(rewardType, rewardAmount) {
  if (!['money', 'points'].includes(rewardType)) return 'rewardType must be money or points';
  if (!Number.isFinite(rewardAmount) || rewardAmount < 1 || rewardAmount > 1_000_000) {
    return 'rewardAmount must be between 1 and 1,000,000';
  }
  return null;
}

async function validateChoreBody(db, body, { requireFutureDue = false } = {}) {
  const title = String(body.title || '').trim().slice(0, 120);
  const description = String(body.description || '').trim().slice(0, 1000);
  const rewardType = body.rewardType;
  const rewardAmount = Math.round(Number(body.rewardAmount));
  if (!title) return { error: 'Title is required' };
  const rewardErr = validateRewardAmount(rewardType, rewardAmount);
  if (rewardErr) return { error: rewardErr };
  // Optional direct assignment — auto-claims, skipping the open board.
  let assignTo = body.assignTo == null || body.assignTo === '' ? null : Number(body.assignTo);
  if (assignTo != null) {
    if (!Number.isFinite(assignTo) || !(await db.getMemberById(assignTo))) return { error: 'No such member to assign to' };
  }
  // Optional time limit — relative (limitHours) XOR hard stop (dueAt), or neither.
  let limitHours = body.limitHours == null || body.limitHours === '' ? null : Number(body.limitHours);
  let dueAt = body.dueAt == null || body.dueAt === '' ? null : Number(body.dueAt);
  if (limitHours != null && dueAt != null) return { error: 'Pick either a time limit or a due date, not both' };
  if (limitHours != null && (!Number.isFinite(limitHours) || limitHours < 1 || limitHours > MAX_LIMIT_HOURS)) {
    return { error: `Time limit must be between 1 hour and ${MAX_LIMIT_HOURS / 24} days` };
  }
  if (dueAt != null) {
    if (!Number.isFinite(dueAt) || Math.abs(dueAt) > 8.64e15) return { error: 'Invalid due date' };
    dueAt = Math.round(dueAt);
    if (requireFutureDue && dueAt <= Date.now()) return { error: 'The due date has to be in the future' };
  }
  // Optional checklist: array of step strings (UI sends textarea lines).
  // Stored as JSON [{t, d}] — d flips as the claimer ticks steps off.
  let checklist = null;
  if (body.checklist != null && body.checklist !== '') {
    const items = Array.isArray(body.checklist) ? body.checklist : null;
    if (!items) return { error: 'checklist must be a list of steps' };
    const steps = items.map((s) => String(typeof s === 'object' ? s.t : s).trim().slice(0, 120)).filter(Boolean);
    if (steps.length > 12) return { error: 'Max 12 checklist steps' };
    if (steps.length) checklist = JSON.stringify(steps.map((t) => ({ t, d: 0 })));
  }
  return {
    title, description, rewardType, rewardAmount,
    needsSupervision: Boolean(body.needsSupervision),
    proofRequired: Boolean(body.proofRequired),
    checklist, limitHours, dueAt, assignTo,
  };
}

/** Slimmer validation for a kid's self-reported task — no assignment,
    checklist, time limit, or supervision/proof flags; those are meaningless
    for something already done. */
function validateSelfReportBody(body) {
  const title = String(body.title || '').trim().slice(0, 120);
  const description = String(body.description || '').trim().slice(0, 1000);
  const rewardType = body.rewardType;
  const rewardAmount = Math.round(Number(body.rewardAmount));
  if (!title) return { error: 'Title is required' };
  const rewardErr = validateRewardAmount(rewardType, rewardAmount);
  if (rewardErr) return { error: rewardErr };
  return { title, description, rewardType, rewardAmount };
}

const parseChecklist = (chore) => (chore.checklist ? JSON.parse(chore.checklist) : null);

/** Absolute deadline (epoch ms) for a chore, or null if it has none yet.
    Hard stops always apply; relative limits only start ticking on claim. */
function deadlineOf(chore) {
  if (chore.due_at) return chore.due_at;
  if (chore.limit_hours && chore.claimed_at) return chore.claimed_at + chore.limit_hours * 3600_000;
  return null;
}

function isExpired(chore) {
  const d = deadlineOf(chore);
  return d != null && d < Date.now() && ['open', 'claimed'].includes(chore.status);
}

async function loadChore(req, res, db) {
  const chore = await db.getChore(req.params.id);
  if (!chore) res.status(404).json({ error: 'No such chore' });
  return chore;
}

/** The one evolving "latest note" fields, or {} if none was sent — spread
    into a setChoreStatus() call so Claim/Done/Unclaim/Extend can all leave
    an optional aside without a dedicated column each. */
function noteFields(req) {
  const note = String((req.body || {}).note || '').trim().slice(0, 500);
  if (!note) return {};
  return { note, note_by: req.member.id, note_at: Date.now() };
}

router.get('/', handle(async (_req, res, db, after) => {
  res.json({ chores: await db.listChores() });
}));

router.post('/', handle(async (req, res, db, after) => {
  const body = req.body || {};
  // "I did this on my own" — any family member can log a task they already
  // did and ask for a reward; it starts straight in the review queue.
  if (body.selfReported) {
    const v = validateSelfReportBody(body);
    if (v.error) return res.status(400).json({ error: v.error });
    return res.status(201).json({
      chore: await db.createChore({ ...v, selfReported: true, createdBy: req.member.id }),
    });
  }
  if (req.member.role !== 'parent') return res.status(403).json({ error: 'Parents only' });
  const v = await validateChoreBody(db, body, { requireFutureDue: true });
  if (v.error) return res.status(400).json({ error: v.error });
  res.status(201).json({ chore: await db.createChore({ ...v, createdBy: req.member.id }) });
}));

router.patch('/:id', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status === 'approved') return res.status(400).json({ error: 'Approved chores are locked' });
  const v = await validateChoreBody(db, {
    ...chore,
    rewardType: chore.reward_type, rewardAmount: chore.reward_amount,
    needsSupervision: chore.needs_supervision, proofRequired: chore.proof_required,
    checklist: parseChecklist(chore),
    limitHours: chore.limit_hours, dueAt: chore.due_at,
    ...req.body,
  });
  if (v.error) return res.status(400).json({ error: v.error });
  // Validation rebuilds steps unticked; keep the claimer's ticks on steps
  // whose text didn't change.
  if (v.checklist && chore.checklist) {
    const oldDone = new Map(JSON.parse(chore.checklist).map((i) => [i.t, i.d]));
    v.checklist = JSON.stringify(JSON.parse(v.checklist).map((i) => ({ t: i.t, d: oldDone.get(i.t) || 0 })));
  }
  res.json({ chore: await db.updateChore(chore.id, v) });
}));

router.delete('/:id', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  const files = await db.deleteChore(chore.id);
  after.commit(() => files.forEach((f) => unlinkMedia(req.householdId, f)));
  res.json({ ok: true });
}));

// Mint (or return) the chore's share token — the capability that makes its
// public share page exist. Any family member can share.
router.post('/:id/share', handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (!(await db.getHousehold()).share_links) {
    return res.status(403).json({ error: 'Share links are off for this household. The owner can turn them on in Household settings.', code: 'sharing_off' });
  }
  res.json({ token: await db.ensureShareToken(chore.id) });
}));

/** Shared raw-body upload: validate mime/size/count, write the file, insert the
    row as `role` ('post' = job attachment, 'proof' = proof of work). */
async function storeUpload(req, res, db, after, chore, role) {
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext) return res.status(415).json({ error: 'Use a JPEG/PNG/WebP/GIF photo or MP4/WebM/MOV video' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Empty upload' });
  const kind = mime.startsWith('image/') ? 'image' : 'video';
  if (kind === 'image' && req.body.length > MAX_IMAGE_BYTES) {
    return res.status(413).json({ error: 'Photo too big (max 10 MB)' });
  }
  if ((await db.listChoreMedia(chore.id, role)).length >= MAX_ATTACHMENTS) {
    return res.status(400).json({ error: `Max ${MAX_ATTACHMENTS} ${role === 'proof' ? 'proof shots' : 'attachments'} per job` });
  }
  const quota = mediaSettings().quotaBytes;
  if (quota && await db.mediaBytes() + req.body.length > quota) {
    return res.status(413).json({ error: `This household’s photo and video space is full (${Math.round(quota / 1048576)} MB). Delete some attachments first.`, code: 'quota' });
  }
  const filename = `${crypto.randomUUID()}.${ext}`;
  await putMedia(req.householdId, filename, req.body, mime);
  after.rollback(() => unlinkMedia(req.householdId, filename));
  res.status(201).json({ media: await db.addChoreMedia({ choreId: chore.id, role, kind, mime, filename, size: req.body.length }) });
}

router.post('/:id/media', requireParent, rawMedia, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  await storeUpload(req, res, db, after, chore, 'post');
}));

// Proof of work — the claimer snaps photos/videos of the finished job while
// it's theirs (in progress or awaiting review). Never public: the share page
// filters role='proof' out.
router.post('/:id/proof', rawMedia, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (!['claimed', 'done'].includes(chore.status)) return res.status(409).json({ error: 'Job is not in progress' });
  if (chore.claimed_by !== req.member.id) return res.status(403).json({ error: 'Not your chore' });
  if (isExpired(chore)) return res.status(409).json({ error: 'Time’s up — ask a parent to extend it first' });
  await storeUpload(req, res, db, after, chore, 'proof');
}));

// Any signed-in member can view. sendFile handles Range so videos can scrub.
router.get('/:id/media/:mid', handle(async (req, res, db, after) => {
  const m = await db.getChoreMedia(req.params.mid);
  if (!m || m.chore_id !== Number(req.params.id)) return res.status(404).json({ error: 'No such media' });
  res.set('Cache-Control', 'private, max-age=31536000, immutable');
  res.later((real) => sendMedia(req, real, req.householdId, m.filename, { mime: m.mime, cache: 'private, max-age=31536000, immutable' }));
}));

// Parents can remove anything; the claimer can remove their own proof shots
// while the job is still theirs.
router.delete('/:id/media/:mid', handle(async (req, res, db, after) => {
  const m = await db.getChoreMedia(req.params.mid);
  if (!m || m.chore_id !== Number(req.params.id)) return res.status(404).json({ error: 'No such media' });
  if (req.member.role !== 'parent') {
    const chore = await db.getChore(m.chore_id);
    const ownProof = m.role === 'proof' && chore.claimed_by === req.member.id
      && ['claimed', 'done'].includes(chore.status);
    if (!ownProof) return res.status(403).json({ error: 'Parents only' });
  }
  await db.deleteChoreMedia(m.id);
  after.commit(() => unlinkMedia(req.householdId, m.filename));
  res.json({ ok: true });
}));

router.post('/:id/claim', handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'open') return res.status(409).json({ error: 'Already taken' });
  if (isExpired(chore)) return res.status(409).json({ error: 'This job has expired — a parent needs to extend it first' });
  res.json({ chore: await db.setChoreStatus(chore.id, {
    status: 'claimed', claimed_by: req.member.id, claimed_at: Date.now(), review_note: null,
    ...noteFields(req),
  }) });
}));

router.post('/:id/unclaim', handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'claimed') return res.status(409).json({ error: 'Not claimed' });
  if (chore.claimed_by !== req.member.id && req.member.role !== 'parent') {
    return res.status(403).json({ error: 'Not your chore' });
  }
  // Once time is up, restarting (which resets a relative clock) is a parent call.
  if (isExpired(chore) && req.member.role !== 'parent') {
    return res.status(403).json({ error: 'Time’s up — a parent has to extend it or put it back' });
  }
  // Back on the board = a fresh start: the previous claimer's proof goes and
  // the checklist unticks.
  const proof = await db.deleteChoreProof(chore.id);
  after.commit(() => proof.forEach((f) => unlinkMedia(req.householdId, f)));
  const steps = parseChecklist(chore);
  res.json({ chore: await db.setChoreStatus(chore.id, {
    status: 'open', claimed_by: null, claimed_at: null, review_note: null,
    checklist: steps ? JSON.stringify(steps.map((s) => ({ t: s.t, d: 0 }))) : null,
    ...noteFields(req),
  }) });
}));

// The claimer ticks a checklist step on/off while working the job.
router.post('/:id/checklist/:idx', handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'claimed') return res.status(409).json({ error: 'Chore is not in progress' });
  if (chore.claimed_by !== req.member.id) return res.status(403).json({ error: 'Not your chore' });
  if (isExpired(chore)) return res.status(409).json({ error: 'Time’s up — ask a parent to extend it first' });
  const steps = parseChecklist(chore);
  const idx = Number(req.params.idx);
  if (!steps || !steps[idx]) return res.status(404).json({ error: 'No such step' });
  steps[idx].d = steps[idx].d ? 0 : 1;
  res.json({ chore: await db.setChoreStatus(chore.id, { checklist: JSON.stringify(steps) }) });
}));

router.post('/:id/done', handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'claimed') return res.status(409).json({ error: 'Chore is not in progress' });
  if (chore.claimed_by !== req.member.id) return res.status(403).json({ error: 'Not your chore' });
  if (isExpired(chore)) {
    return res.status(409).json({ error: 'Time’s up on this one — ask a parent to extend it or put it back on the board' });
  }
  const steps = parseChecklist(chore);
  if (steps && steps.some((s) => !s.d)) {
    return res.status(409).json({ error: 'Tick off every step on the checklist first ☑️' });
  }
  if (chore.proof_required && !(await db.listChoreMedia(chore.id, 'proof')).length) {
    return res.status(409).json({ error: 'This job needs proof — snap a photo or video of the finished work first 📸' });
  }
  const fields = { status: 'done', done_at: Date.now(), ...noteFields(req) };
  // Optional "ask for more" — same reward currency as the posted job (only
  // the amount is negotiable), kept separate so the parent still sees the
  // original alongside the ask when they approve.
  const requestMore = (req.body || {}).requestMore;
  if (requestMore) {
    const amount = Math.round(Number(requestMore.amount));
    const rewardErr = validateRewardAmount(chore.reward_type, amount);
    if (rewardErr) return res.status(400).json({ error: rewardErr });
    fields.requested_reward_type = chore.reward_type;
    fields.requested_reward_amount = amount;
    fields.reward_request_note = String(requestMore.reason || '').trim().slice(0, 300) || null;
  }
  res.json({ chore: await db.setChoreStatus(chore.id, fields) });
}));

router.post('/:id/approve', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (!['claimed', 'done'].includes(chore.status) || !chore.claimed_by) {
    return res.status(409).json({ error: 'Nothing to approve yet' });
  }
  const body = req.body || {};
  let amount;
  if (body.amount != null && body.amount !== '') {
    amount = Math.round(Number(body.amount));
    const rewardErr = validateRewardAmount(chore.reward_type, amount);
    if (rewardErr) return res.status(400).json({ error: rewardErr });
  }
  const note = String(body.note || '').trim().slice(0, 500) || null;
  res.json({ chore: await db.approveChore(chore.id, req.member.id, { amount, note }) });
}));

router.post('/:id/sendback', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'done') return res.status(409).json({ error: 'Chore is not awaiting review' });
  const note = String((req.body || {}).note || '').trim().slice(0, 300);
  res.json({ chore: await db.setChoreStatus(chore.id, { status: 'claimed', done_at: null, review_note: note || 'Needs another pass' }) });
}));

// Parent gives more time on a job with a time limit / due date. `hours` is
// counted from the current deadline — or from now, if that's already in the
// past — so extending a long-expired job actually yields usable time.
router.post('/:id/extend', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (!['open', 'claimed'].includes(chore.status)) return res.status(409).json({ error: 'Nothing to extend' });
  const current = deadlineOf(chore);
  if (current == null) return res.status(400).json({ error: 'This job has no time limit' });
  const hours = Number((req.body || {}).hours);
  if (!Number.isFinite(hours) || hours < 1 || hours > MAX_LIMIT_HOURS) {
    return res.status(400).json({ error: `Extension must be between 1 hour and ${MAX_LIMIT_HOURS / 24} days` });
  }
  const newDeadline = Math.max(current, Date.now()) + hours * 3600_000;
  const fields = chore.due_at
    ? { due_at: Math.round(newDeadline) }
    : { limit_hours: (newDeadline - chore.claimed_at) / 3600_000 };
  res.json({ chore: await db.setChoreStatus(chore.id, { ...fields, ...noteFields(req) }) });
}));

router.post('/:id/repost', requireParent, handle(async (req, res, db, after) => {
  const chore = await loadChore(req, res, db);
  if (!chore) return;
  if (chore.status !== 'approved') return res.status(409).json({ error: 'Only finished chores can be reposted' });
  const copy = await db.createChore({
    title: chore.title,
    description: chore.description,
    rewardType: chore.reward_type,
    rewardAmount: chore.reward_amount,
    needsSupervision: chore.needs_supervision,
    proofRequired: chore.proof_required,
    checklist: chore.checklist
      ? JSON.stringify(parseChecklist(chore).map((s) => ({ t: s.t, d: 0 }))) : null,
    limitHours: chore.limit_hours,
    // A hard due date only carries over if it hasn't passed yet.
    dueAt: chore.due_at && chore.due_at > Date.now() ? chore.due_at : null,
    createdBy: req.member.id,
  });
  // Carry the POSTING's attachments over (not the old proof) — copy the
  // files so each chore owns its own.
  for (const m of await db.listChoreMedia(chore.id, 'post')) {
    const filename = `${crypto.randomUUID()}${path.extname(m.filename)}`;
    const quota = mediaSettings().quotaBytes;
    if (quota && await db.mediaBytes() + m.size > quota) continue; // no room: repost without it
    try {
      await copyMedia(req.householdId, m.filename, filename);
    } catch { continue; /* missing file — repost the job without that attachment */ }
    after.rollback(() => unlinkMedia(req.householdId, filename));
    await db.addChoreMedia({ choreId: copy.id, kind: m.kind, mime: m.mime, filename, size: m.size });
  }
  res.status(201).json({ chore: await db.getChore(copy.id) });
}));

module.exports = router;
