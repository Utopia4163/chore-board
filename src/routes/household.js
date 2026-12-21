/**
 * household.js — settings of the signed-in person's household (owner only).
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { cleanCurrency, cleanTimeZone } = require('../household');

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
  const household = Object.keys(fields).length ? await db.updateHousehold(fields) : await db.getHousehold();
  res.json({ household: { currency: household.currency, timeZone: household.time_zone } });
}));

module.exports = router;
