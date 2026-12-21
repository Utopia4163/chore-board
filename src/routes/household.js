/**
 * household.js — settings of the signed-in person's household (owner only).
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { cleanCurrency, cleanTimeZone } = require('../household');
const route = require('../route');
const accounts = require('../accounts');
const { inHousehold } = require('../db');
const portability = require('../portability');
const { addStarterJobs } = require('../starter');

const router = express.Router();

router.patch('/', handle(async (req, res, db) => {
  if (!await db.isOwner(req.member.id)) {
    return res.status(403).json({ error: 'Only the household owner can change this' });
  }
  const body = req.body || {};
  const fields = {};
  if (body.currency !== undefined) {
    fields.currency = cleanCurrency(body.currency);
    if (!fields.currency) return res.status(400).json({ error: 'Currency must be 1 to 5 characters, such as $ or CHF' });
  }
  if (body.timeZone !== undefined) {
    fields.time_zone = cleanTimeZone(body.timeZone);
    if (!fields.time_zone) return res.status(400).json({ error: 'Unknown time zone' });
  }
  if (body.shareLinks !== undefined) {
    if (typeof body.shareLinks !== 'boolean') return res.status(400).json({ error: 'shareLinks must be true or false' });
    fields.share_links = body.shareLinks;
  }
  const household = Object.keys(fields).length ? await db.updateHousehold(fields) : await db.getHousehold();
  res.json({ household: { currency: household.currency, timeZone: household.time_zone, shareLinks: household.share_links } });
}));

const ownerOnly = (req, res) => {
  if (req.member.is_owner && req.session.userId) return true;
  res.status(403).json({ error: 'Only the household owner can do this' });
  return false;
};

// Hand ownership to another parent who has an account.
// A parent adds the starter jobs to an empty board.
router.post('/starter-jobs', handle(async (req, res, db) => {
  if (req.member.role !== 'parent') return res.status(403).json({ error: 'Parents only' });
  const added = await addStarterJobs(db, req.member.id);
  if (!added) return res.status(409).json({ error: 'The board already has jobs on it' });
  res.status(201).json({ added });
}));

router.post('/transfer', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await accounts.reauth(req.session.userId, req.body?.password);
  const result = await inHousehold(req.householdId, { lock: true }, async (db) => {
    const target = await db.getMemberById(Number(req.body?.memberId));
    if (!target || target.role !== 'parent' || !target.email || target.id === req.member.id) {
      return { status: 400, error: 'Pick another parent who has an account' };
    }
    await db.transferOwnership(req.member.id, target.id);
  });
  if (result) return res.status(result.status).json({ error: result.error });
  res.json({ ok: true });
}));

// Delete the household and everything in it.
router.delete('/', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await accounts.deleteHousehold(req.householdId, req.session.userId, req.body || {});
  res.json({ ok: true });
}));

// Download everything as one archive (no passwords, sessions, PINs, sign-ins, e-mail addresses or share tokens).
router.get('/export', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const data = await portability.readExport(req.householdId);
  const day = new Date(data.exportedAt).toISOString().slice(0, 10);
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="chore-board-export-${day}.zip"` });
  portability.writeArchive(res, req.householdId, data);
}));

// Put an uploaded archive aside (step 1), look at it (step 2), then import it (step 3).
router.post('/import/upload', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await portability.requireEmpty(req.householdId);
  const id = await portability.receiveArchive(req.householdId, req);
  res.status(201).json({ id });
}));

router.post('/import/preview', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  res.json(await portability.preview(req.householdId, req.body?.id));
}));

router.post('/import', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await portability.importArchive(req.householdId, req.member.id, req.body?.id, Number(req.body?.parent));
  res.json({ ok: true });
}));

// "Remind me later": hide the reminder for a week.
router.post('/export-reminder/snooze', route(async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await inHousehold(req.householdId, { lock: true }, (db) => db.updateHousehold({ export_snooze_until: Date.now() + 7 * 24 * 60 * 60 * 1000 }));
  res.json({ ok: true });
}));

module.exports = router;
