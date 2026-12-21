/**
 * portability.js — export a household as one archive and import it into a new,
 * empty household.
 *
 * Archive (a ZIP): `export.json` (versioned) plus `media/<file>`. It holds
 * nothing that signs anyone in: no passwords, sessions, PINs, sign-in identities,
 * e-mail addresses or share tokens. Members come back as profiles.
 *
 * An archive is untrusted input on the way in: names, sizes, types and every
 * reference are checked before anything is stored, and file bytes are sniffed.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yazl = require('yazl');
const yauzl = require('yauzl');
const { inHousehold } = require('./db');
const { openMedia, putMedia, unlinkMedia } = require('./media');
const { mediaSettings } = require('./config');
const { cleanCurrency, cleanTimeZone } = require('./household');

const FORMAT = 'chore-board-export';
const VERSION = 1;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_ROWS = 100000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const MAX_ATTACHMENTS = 4;
const TEMP_TTL_MS = 60 * 60 * 1000;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; this.refused = true; }
}

const EXT_MIME = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};
const MEDIA_NAME = /^media\/([A-Za-z0-9_-]{1,64})\.(jpg|png|webp|gif|mp4|webm|mov)$/;

// ─── Export ──────────────────────────────────────────────────────────────────

/** Everything in a household that belongs in an archive, as plain data. */
async function collect(db, client, householdId) {
  const rows = async (sql) => (await client.query(sql, [householdId])).rows;
  const household = (await client.query(
    'SELECT name, currency, time_zone FROM households WHERE id = $1', [householdId])).rows[0];
  const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
  const CHORE = ['title', 'description', 'reward_type', 'reward_amount', 'needs_supervision', 'proof_required', 'checklist',
    'status', 'created_by', 'claimed_by', 'claimed_at', 'done_at', 'approved_at', 'review_note', 'limit_hours', 'due_at',
    'self_reported', 'requested_reward_type', 'requested_reward_amount', 'reward_request_note', 'note', 'note_by', 'note_at',
    'created_at'];
  const HABIT = ['title', 'member_id', 'target_days', 'reward_points', 'streak_count', 'last_checkin', 'state', 'missed_days',
    'voided_on', 'best_streak', 'completions', 'created_by', 'decision_note', 'created_at'];
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: Date.now(),
    household: { name: household.name, currency: household.currency, timeZone: household.time_zone },
    members: (await rows('SELECT * FROM memberships WHERE household_id = $1 ORDER BY id')).map((m) => ({
      ref: m.id, name: m.name, avatar: m.avatar, role: m.role, isOwner: m.is_owner, createdAt: m.created_at,
      removedAt: m.removed_at,
    })),
    chores: (await rows('SELECT * FROM chores WHERE household_id = $1 ORDER BY id')).map((c) => ({ ref: c.id, ...pick(c, CHORE) })),
    media: (await rows('SELECT * FROM chore_media WHERE household_id = $1 ORDER BY id')).map((m) => ({
      chore: m.chore_id, role: m.role, kind: m.kind, mime: m.mime, file: m.filename, size: m.size, createdAt: m.created_at,
    })),
    ledger: (await rows('SELECT * FROM ledger WHERE household_id = $1 ORDER BY id')).map((l) => ({
      member: l.member_id, chore: l.chore_id, kind: l.kind, amount: l.amount, note: l.note, createdAt: l.created_at,
    })),
    redemptions: (await rows('SELECT * FROM redemptions WHERE household_id = $1 ORDER BY id')).map((r) => ({
      member: r.member_id, points: r.points, wish: r.wish, status: r.status, decidedBy: r.decided_by, decidedAt: r.decided_at,
      decisionNote: r.decision_note, createdAt: r.created_at,
    })),
    habits: (await rows('SELECT * FROM habits WHERE household_id = $1 ORDER BY id')).map((h) => ({ ref: h.id, ...pick(h, HABIT) })),
  };
}

/** Read the household's data (and note that an export was made). */
async function readExport(householdId) {
  return inHousehold(householdId, { lock: true }, async (db, client) => {
    const data = await collect(db, client, householdId);
    await client.query('UPDATE households SET last_export_at = $2 WHERE id = $1', [householdId, data.exportedAt]);
    return data;
  });
}

/** Stream the archive into `out` (a response). Files are read one at a time. */
function writeArchive(out, householdId, data) {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify(data, null, 1)), 'export.json');
  const seen = new Set();
  for (const m of data.media) {
    if (seen.has(m.file)) continue;
    seen.add(m.file);
    zip.addReadStreamLazy(`media/${m.file}`, { compress: false }, (cb) => {
      openMedia(householdId, m.file).then(async (file) => {
        if (!file || !file.size) return cb(new Error(`missing file ${m.file}`));
        cb(null, await file.stream(0, file.size - 1));
      }).catch(cb);
    });
  }
  zip.end();
  zip.outputStream.on('error', () => out.destroy());
  zip.outputStream.pipe(out);
}

// ─── Reading an archive ──────────────────────────────────────────────────────

const openZip = (file) => new Promise((resolve, reject) => {
  yauzl.open(file, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
    (err, zip) => (err ? reject(new Refused(400, 'This is not a Chore Board export (not a readable ZIP file)')) : resolve(zip)));
});

const listEntries = (zip) => new Promise((resolve, reject) => {
  const entries = [];
  zip.on('entry', (entry) => {
    if (entries.length >= MAX_ENTRIES) return reject(new Refused(400, 'The archive has too many files'));
    entries.push(entry);
    zip.readEntry();
  });
  zip.on('end', () => resolve(entries));
  zip.on('error', () => reject(new Refused(400, 'The archive is damaged')));
  zip.readEntry();
});

/** An entry's bytes, never more than `max`. */
const readEntry = (zip, entry, max) => new Promise((resolve, reject) => {
  if (entry.uncompressedSize > max) return reject(new Refused(400, `${entry.fileName} is too big`));
  zip.openReadStream(entry, (err, stream) => {
    if (err) return reject(new Refused(400, 'The archive is damaged or uses an unsupported feature'));
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => {
      size += c.length;
      if (size > max) { stream.destroy(); reject(new Refused(400, `${entry.fileName} is too big`)); } else chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => reject(new Refused(400, 'The archive is damaged')));
  });
});

// ─── Checking the contents ───────────────────────────────────────────────────

const text = (v, max, { required = false, nullable = true } = {}) => {
  if (v === null || v === undefined || v === '') {
    if (required) throw new Refused(400, 'The export is missing a required text value');
    return nullable ? null : '';
  }
  if (typeof v !== 'string') throw new Refused(400, 'The export has a text value of the wrong type');
  const s = v.trim().slice(0, max);
  if (required && !s) throw new Refused(400, 'The export is missing a required text value');
  return s;
};
const int = (v, { min = 0, max = 2147483647, nullable = false } = {}) => {
  if (v === null || v === undefined) {
    if (nullable) return null;
    throw new Refused(400, 'The export is missing a number');
  }
  if (!Number.isInteger(v) || v < min || v > max) throw new Refused(400, 'The export has a number out of range');
  return v;
};
const time = (v, nullable = true) => int(v, { min: 0, max: 8.64e15, nullable });
const oneOf = (v, list, nullable = false) => {
  if (v === null || v === undefined) {
    if (nullable) return null;
    throw new Refused(400, 'The export is missing a value');
  }
  if (!list.includes(v)) throw new Refused(400, 'The export has an unknown value');
  return v;
};
const flag = (v) => (v ? 1 : 0);

function rowsOf(data, key) {
  const list = data[key];
  if (!Array.isArray(list) || list.length > MAX_ROWS) throw new Refused(400, `The export has no valid "${key}" list`);
  for (const item of list) if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Refused(400, `The export has a bad "${key}" entry`);
  return list;
}

function checklistOf(v) {
  if (v === null || v === undefined || v === '') return null;
  let steps;
  try { steps = typeof v === 'string' ? JSON.parse(v) : v; } catch { throw new Refused(400, 'The export has an unreadable checklist'); }
  if (!Array.isArray(steps) || steps.length > 50) throw new Refused(400, 'The export has an unreadable checklist');
  return JSON.stringify(steps.map((s) => ({ t: text(s?.t, 120, { required: true }), d: s?.d ? 1 : 0 })));
}

/** Turn parsed JSON into rows we are willing to store, or refuse it. */
function validate(data, entryNames) {
  if (!data || typeof data !== 'object' || data.format !== FORMAT) throw new Refused(400, 'This is not a Chore Board export');
  if (data.version !== VERSION) throw new Refused(400, `This export is version ${data.version}; this server reads version ${VERSION}`);

  const hh = data.household && typeof data.household === 'object' ? data.household : {};
  const household = {
    name: text(hh.name, 80) || 'My household',
    currency: hh.currency == null ? null : cleanCurrency(hh.currency),
    timeZone: hh.timeZone == null ? null : cleanTimeZone(hh.timeZone),
  };

  const members = rowsOf(data, 'members').map((m) => ({
    ref: int(m.ref, { min: 1 }),
    name: text(m.name, 40, { required: true }),
    avatar: text(m.avatar, 16) || '🙂',
    role: oneOf(m.role, ['parent', 'kid']),
    isOwner: m.isOwner === true,
    createdAt: time(m.createdAt, false),
    removedAt: time(m.removedAt),
  }));
  const memberRefs = new Set(members.map((m) => m.ref));
  if (memberRefs.size !== members.length) throw new Refused(400, 'The export repeats a member');
  const member = (v, nullable = false) => {
    const ref = int(v, { min: 1, nullable });
    if (ref !== null && !memberRefs.has(ref)) throw new Refused(400, 'The export points at a member who is not in it');
    return ref;
  };

  const chores = rowsOf(data, 'chores').map((c) => {
    const out = {
      ref: int(c.ref, { min: 1 }),
      title: text(c.title, 120, { required: true }),
      description: text(c.description, 1000, { nullable: false }),
      rewardType: oneOf(c.reward_type, ['money', 'points']),
      rewardAmount: int(c.reward_amount, { min: 0, max: 1_000_000_000 }),
      needsSupervision: flag(c.needs_supervision),
      proofRequired: flag(c.proof_required),
      checklist: checklistOf(c.checklist),
      status: oneOf(c.status, ['open', 'claimed', 'done', 'approved']),
      createdBy: member(c.created_by),
      claimedBy: member(c.claimed_by, true),
      claimedAt: time(c.claimed_at), doneAt: time(c.done_at), approvedAt: time(c.approved_at),
      reviewNote: text(c.review_note, 500),
      limitHours: c.limit_hours == null ? null : (Number.isFinite(c.limit_hours) && c.limit_hours > 0 && c.limit_hours <= 24 * 366 ? c.limit_hours : (() => { throw new Refused(400, 'The export has a bad time limit'); })()),
      dueAt: time(c.due_at),
      selfReported: flag(c.self_reported),
      requestedRewardType: oneOf(c.requested_reward_type, ['money', 'points'], true),
      requestedRewardAmount: int(c.requested_reward_amount, { min: 0, max: 1_000_000_000, nullable: true }),
      rewardRequestNote: text(c.reward_request_note, 300),
      note: text(c.note, 500), noteBy: member(c.note_by, true), noteAt: time(c.note_at),
      createdAt: time(c.created_at, false),
    };
    if (['claimed', 'done'].includes(out.status) && out.claimedBy === null) throw new Refused(400, 'The export has a job in progress that nobody has');
    return out;
  });
  const choreRefs = new Set(chores.map((c) => c.ref));
  if (choreRefs.size !== chores.length) throw new Refused(400, 'The export repeats a job');
  const chore = (v, nullable = false) => {
    const ref = int(v, { min: 1, nullable });
    if (ref !== null && !choreRefs.has(ref)) throw new Refused(400, 'The export points at a job that is not in it');
    return ref;
  };

  const perChore = new Map();
  const files = new Set();
  const media = rowsOf(data, 'media').map((m) => {
    const file = text(m.file, 80, { required: true });
    const match = /^([A-Za-z0-9_-]{1,64})\.(jpg|png|webp|gif|mp4|webm|mov)$/.exec(file);
    if (!match || !entryNames.has(`media/${file}`)) throw new Refused(400, 'The export lists a photo or video that is not in the archive');
    if (files.has(file)) throw new Refused(400, 'The export uses the same file twice');
    files.add(file);
    const out = { chore: chore(m.chore), role: oneOf(m.role, ['post', 'proof']), file, ext: match[2], createdAt: time(m.createdAt, false) };
    const key = `${out.chore}:${out.role}`;
    perChore.set(key, (perChore.get(key) || 0) + 1);
    if (perChore.get(key) > MAX_ATTACHMENTS) throw new Refused(400, 'The export has too many attachments on one job');
    return out;
  });

  const ledger = rowsOf(data, 'ledger').map((l) => ({
    member: member(l.member), chore: chore(l.chore, true), kind: oneOf(l.kind, ['money', 'points']),
    amount: int(l.amount, { min: -1_000_000_000, max: 1_000_000_000 }), note: text(l.note, 500, { nullable: false }),
    createdAt: time(l.createdAt, false),
  }));
  const redemptions = rowsOf(data, 'redemptions').map((r) => ({
    member: member(r.member), points: int(r.points, { min: 0, max: 1_000_000_000 }), wish: text(r.wish, 300, { nullable: false }),
    status: oneOf(r.status, ['pending', 'approved', 'declined']), decidedBy: member(r.decidedBy, true), decidedAt: time(r.decidedAt),
    decisionNote: text(r.decisionNote, 300), createdAt: time(r.createdAt, false),
  }));
  const habits = rowsOf(data, 'habits').map((h) => ({
    title: text(h.title, 120, { required: true }), member: member(h.member_id), targetDays: int(h.target_days, { min: 1, max: 3650 }),
    rewardPoints: int(h.reward_points, { min: 0, max: 1_000_000 }), streakCount: int(h.streak_count, { max: 100000 }),
    lastCheckin: text(h.last_checkin, 10), state: oneOf(h.state, ['active', 'pending']), missedDays: int(h.missed_days, { max: 100000, nullable: true }),
    voidedOn: text(h.voided_on, 10), bestStreak: int(h.best_streak, { max: 100000 }),
    completions: int(h.completions, { max: 100000 }), createdBy: member(h.created_by), decisionNote: text(h.decision_note, 300),
    createdAt: time(h.created_at, false),
  }));
  for (const h of habits) for (const d of [h.lastCheckin, h.voidedOn]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Refused(400, 'The export has a bad date');

  return { household, members, chores, media, ledger, redemptions, habits };
}

/** Does the start of these bytes match the file type its name claims? */
function looksLike(ext, b) {
  const at = (i, s) => b.length >= i + s.length && b.subarray(i, i + s.length).toString('latin1') === s;
  switch (ext) {
    case 'jpg': return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'png': return b.length > 8 && b[0] === 0x89 && at(1, 'PNG');
    case 'gif': return at(0, 'GIF87a') || at(0, 'GIF89a');
    case 'webp': return at(0, 'RIFF') && at(8, 'WEBP');
    case 'mp4': case 'mov': return at(4, 'ftyp');
    case 'webm': return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    default: return false;
  }
}

// ─── Import ──────────────────────────────────────────────────────────────────

const importsDir = () => path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'imports');

/** Largest archive we will accept. */
function maxArchiveBytes() {
  const { quotaBytes } = mediaSettings();
  return quotaBytes ? quotaBytes + MAX_JSON_BYTES + 1024 * 1024 : 1024 * 1024 * 1024;
}

/** Remember an uploaded archive until the owner confirms. Returns its id. */
async function receiveArchive(householdId, req) {
  const dir = importsDir();
  await fs.promises.mkdir(dir, { recursive: true });
  for (const name of await fs.promises.readdir(dir)) { // sweep leftovers
    const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > TEMP_TTL_MS) fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
  }
  const id = `${householdId}-${crypto.randomBytes(16).toString('hex')}`;
  const file = path.join(dir, `${id}.zip`);
  const limit = maxArchiveBytes();
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    let size = 0;
    const fail = (err) => { out.destroy(); fs.promises.rm(file, { force: true }).catch(() => {}); reject(err); };
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.unpipe(out); req.resume(); fail(new Refused(413, `This file is bigger than the ${Math.round(limit / 1048576)} MB this server accepts`)); }
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => (size ? resolve() : fail(new Refused(400, 'The upload was empty'))));
    req.pipe(out);
  });
  return id;
}

const archivePath = (householdId, id) => {
  if (!new RegExp(`^${householdId}-[0-9a-f]{32}$`).test(String(id))) throw new Refused(404, 'That upload is gone. Choose the file again.');
  return path.join(importsDir(), `${id}.zip`);
};
const discard = (file) => fs.promises.rm(file, { force: true }).catch(() => {});

/** Open and check an archive. Returns the validated rows and a way to read its files. */
async function inspect(file) {
  let zip;
  try { zip = await openZip(file); } catch (err) { throw err; }
  try {
    const entries = await listEntries(zip);
    const byName = new Map();
    let total = 0;
    for (const e of entries) {
      if (/\/$/.test(e.fileName)) { if (e.fileName !== 'media/') throw new Refused(400, `Unexpected folder in the archive: ${e.fileName}`); continue; }
      if (e.fileName !== 'export.json' && !MEDIA_NAME.test(e.fileName)) throw new Refused(400, `Unexpected file in the archive: ${e.fileName.slice(0, 60)}`);
      if (byName.has(e.fileName)) throw new Refused(400, 'The archive repeats a file name');
      byName.set(e.fileName, e);
      total += e.uncompressedSize;
    }
    if (!byName.has('export.json')) throw new Refused(400, 'This is not a Chore Board export (no export.json)');
    const limit = maxArchiveBytes();
    if (total > limit) throw new Refused(413, 'The archive is bigger than this server accepts once unpacked');
    let data;
    try { data = JSON.parse((await readEntry(zip, byName.get('export.json'), MAX_JSON_BYTES)).toString('utf8')); } catch (err) {
      throw err.refused ? err : new Refused(400, 'export.json is not valid JSON');
    }
    const parsed = validate(data, new Set(byName.keys()));
    // Every file we will store must be a sensible size for its type and fit the quota.
    let mediaBytes = 0;
    for (const m of parsed.media) {
      const e = byName.get(`media/${m.file}`);
      const isImage = EXT_MIME[m.ext].startsWith('image/');
      if (!e.uncompressedSize || e.uncompressedSize > (isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
        throw new Refused(400, `A ${isImage ? 'photo' : 'video'} in the archive is empty or too big`);
      }
      mediaBytes += e.uncompressedSize;
    }
    const { quotaBytes } = mediaSettings();
    if (quotaBytes && mediaBytes > quotaBytes) {
      throw new Refused(413, `The photos and videos in this export take ${Math.round(mediaBytes / 1048576)} MB; this server keeps ${Math.round(quotaBytes / 1048576)} MB per household`);
    }
    return { zip, byName, parsed, exportedAt: data.exportedAt };
  } catch (err) { zip.close(); throw err; }
}

async function requireEmpty(householdId) {
  const empty = await inHousehold(householdId, {}, (db) => db.isEmpty());
  if (!empty) throw new Refused(409, 'You can only import into a new household with nothing in it yet');
}

/** Describe an uploaded archive for the owner to confirm. */
async function preview(householdId, id) {
  await requireEmpty(householdId);
  const file = archivePath(householdId, id);
  if (!fs.existsSync(file)) throw new Refused(404, 'That upload is gone. Choose the file again.');
  let found;
  try { found = await inspect(file); } catch (err) { await discard(file); throw err; }
  found.zip.close();
  const { parsed } = found;
  return {
    id,
    exportedAt: found.exportedAt,
    household: parsed.household.name,
    counts: {
      members: parsed.members.filter((m) => !m.removedAt).length, jobs: parsed.chores.length,
      photosAndVideos: parsed.media.length, habits: parsed.habits.length,
    },
    parents: parsed.members.filter((m) => m.role === 'parent' && !m.removedAt)
      .map((m) => ({ ref: m.ref, name: m.name, avatar: m.avatar })),
  };
}

/** Store the archive's contents in the (empty) household. `ownerMemberId` takes the place of `parentRef`. */
async function importArchive(householdId, ownerMemberId, id, parentRef) {
  await requireEmpty(householdId);
  const file = archivePath(householdId, id);
  if (!fs.existsSync(file)) throw new Refused(404, 'That upload is gone. Choose the file again.');
  let found;
  try { found = await inspect(file); } catch (err) { await discard(file); throw err; }
  const { zip, byName, parsed } = found;
  const written = [];
  let keep = false; // a wrong choice of parent does not use up the upload
  try {
    const chosen = parsed.members.find((m) => m.ref === parentRef && m.role === 'parent' && !m.removedAt);
    if (!chosen) { keep = true; throw new Refused(400, 'Choose which parent profile is you'); }

    // Read and check every file before touching the database.
    const bytes = new Map();
    for (const m of parsed.media) {
      const buf = await readEntry(zip, byName.get(`media/${m.file}`), EXT_MIME[m.ext].startsWith('image/') ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES);
      if (!looksLike(m.ext, buf)) throw new Refused(400, 'A file in the archive is not the photo or video its name says');
      bytes.set(m.file, buf);
    }

    await inHousehold(householdId, { lock: true }, async (db, client) => {
      if (!await db.isEmpty()) throw new Refused(409, 'You can only import into a new household with nothing in it yet');
      const q = (sql, params) => client.query(sql, params);

      const h = parsed.household;
      await q('UPDATE households SET name = $2, currency = COALESCE($3, currency), time_zone = COALESCE($4, time_zone) WHERE id = $1',
        [householdId, h.name, h.currency, h.timeZone]);

      const memberId = new Map([[chosen.ref, ownerMemberId]]);
      for (const m of parsed.members) {
        if (m.ref === chosen.ref) continue;
        const { rows } = await q(
          `INSERT INTO memberships (household_id, name, avatar, role, is_owner, created_at, removed_at)
           VALUES ($1, $2, $3, $4, false, $5, $6) RETURNING id`,
          [householdId, m.name, m.avatar, m.role, m.createdAt, m.removedAt]);
        memberId.set(m.ref, rows[0].id);
      }
      const mid = (ref) => (ref == null ? null : memberId.get(ref));

      const choreId = new Map();
      for (const c of parsed.chores) {
        const { rows } = await q(
          `INSERT INTO chores (household_id, title, description, reward_type, reward_amount, needs_supervision, proof_required,
             checklist, status, created_by, claimed_by, claimed_at, done_at, approved_at, review_note, limit_hours, due_at,
             self_reported, requested_reward_type, requested_reward_amount, reward_request_note, note, note_by, note_at, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
          [householdId, c.title, c.description, c.rewardType, c.rewardAmount, c.needsSupervision, c.proofRequired, c.checklist,
            c.status, mid(c.createdBy), mid(c.claimedBy), c.claimedAt, c.doneAt, c.approvedAt, c.reviewNote, c.limitHours, c.dueAt,
            c.selfReported, c.requestedRewardType, c.requestedRewardAmount, c.rewardRequestNote, c.note, mid(c.noteBy), c.noteAt,
            c.createdAt]);
        choreId.set(c.ref, rows[0].id);
      }

      for (const m of parsed.media) {
        const buf = bytes.get(m.file);
        const name = `${crypto.randomUUID()}.${m.ext}`;
        const mime = EXT_MIME[m.ext];
        await putMedia(householdId, name, buf, mime);
        written.push(name);
        await q(
          `INSERT INTO chore_media (household_id, chore_id, role, kind, mime, filename, size, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [householdId, choreId.get(m.chore), m.role, mime.startsWith('image/') ? 'image' : 'video', mime, name, buf.length, m.createdAt]);
      }
      for (const l of parsed.ledger) {
        await q('INSERT INTO ledger (household_id, member_id, chore_id, kind, amount, note, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [householdId, mid(l.member), l.chore == null ? null : choreId.get(l.chore), l.kind, l.amount, l.note, l.createdAt]);
      }
      for (const r of parsed.redemptions) {
        await q(
          `INSERT INTO redemptions (household_id, member_id, points, wish, status, decided_by, decided_at, decision_note, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [householdId, mid(r.member), r.points, r.wish, r.status, mid(r.decidedBy), r.decidedAt, r.decisionNote, r.createdAt]);
      }
      for (const x of parsed.habits) {
        await q(
          `INSERT INTO habits (household_id, title, member_id, target_days, reward_points, streak_count, last_checkin, state,
             missed_days, voided_on, best_streak, completions, created_by, decision_note, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [householdId, x.title, mid(x.member), x.targetDays, x.rewardPoints, x.streakCount, x.lastCheckin, x.state,
            x.missedDays, x.voidedOn, x.bestStreak, x.completions, mid(x.createdBy), x.decisionNote, x.createdAt]);
      }
      // The household stays as it was: the importer is the one owner.
    });
  } catch (err) {
    await Promise.all(written.map((f) => unlinkMedia(householdId, f)));
    throw err;
  } finally {
    zip.close();
    if (!keep) await discard(file);
  }
}

// ─── Reminder ────────────────────────────────────────────────────────────────

/** Whether the owner should be reminded to make an export. */
const reminderDue = (household, now = Date.now()) =>
  now > (household.export_snooze_until || 0) && now - (household.last_export_at || household.created_at || now) > MONTH_MS;

module.exports = {
  Refused, FORMAT, VERSION, readExport, writeArchive, receiveArchive, preview, importArchive, requireEmpty, reminderDue, MONTH_MS,
};
