/**
 * habits.js — daily habit streaks (separate from the job board).
 *
 * A parent assigns a habit to one member: do it target_days days IN A ROW and
 * reward_points land in the ledger (points only — streaks never pay cash),
 * then the next cycle starts automatically.
 *
 * Miss handling (computed lazily on every read — no cron):
 *   missed 1-2 days → the streak freezes; the kid asks a parent for
 *                     forgiveness. Forgive = the streak resumes (missed days
 *                     don't count); deny = the streak restarts at 0.
 *   missed 3+ days → the streak voids automatically (reset to 0, no appeal;
 *                     the card shows the loss until the kid checks in again).
 *
 * "Days" are calendar dates in the household's time zone (UTC until one is
 * chosen). A fresh streak (count 0) can start on any day; only a running streak
 * can be lost.
 */

'use strict';

const express = require('express');
const { handle } = require('../handle');
const { requireParent } = require('../auth');
const { todayIn } = require('../household');

const router = express.Router();

const today = async (db) => todayIn((await db.getHousehold()).time_zone);
// Date arithmetic on the calendar date itself, so daylight saving cannot skew it.
const dayBefore = (date) => new Date(Date.parse(date) - 86400_000).toISOString().slice(0, 10);
// Both args are YYYY-MM-DD → Date.parse gives UTC midnights, so the diff is
// an exact whole number of days.
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400_000);

const VOID_AFTER_MISSES = 3; // miss this many days in a row → streak voids

/**
 * Compute a habit's live view: auto-void an over-missed streak (the one lazy
 * WRITE), then derive what the UI/routes need. Returns the habit row +
 * { checkedToday, missedDays, needsForgiveness, canCheckin }.
 */
async function evaluate(db, habit) {
  let h = habit;
  const t = await today(db);
  let gap = h.last_checkin ? daysBetween(h.last_checkin, t) : null;

  // A running streak left unattended too long dies on its own — no appeal.
  if (h.state === 'active' && h.streak_count > 0 && gap != null && gap - 1 >= VOID_AFTER_MISSES) {
    h = await db.updateHabit(h.id, { streak_count: 0, last_checkin: null, missed_days: null, voided_on: t });
    gap = null;
  }

  const checkedToday = gap != null && gap <= 0;
  // Only a running streak accrues misses; count 0 can (re)start any day.
  const missedDays = h.state === 'active' && h.streak_count > 0 && gap != null && gap > 1 ? gap - 1 : 0;
  return {
    ...h,
    checkedToday,
    missedDays,
    needsForgiveness: missedDays > 0,
    canCheckin: h.state === 'active' && !checkedToday && missedDays === 0,
  };
}

async function loadHabit(req, res, db) {
  const habit = await db.getHabit(req.params.id);
  if (!habit) res.status(404).json({ error: 'No such habit' });
  return habit;
}

async function validateHabitBody(db, body) {
  const title = String(body.title || '').trim().slice(0, 120);
  const memberId = Number(body.memberId);
  const targetDays = Math.round(Number(body.targetDays));
  const rewardPoints = Math.round(Number(body.rewardPoints));
  if (!title) return { error: 'Title is required' };
  if (!await db.getMemberById(memberId)) return { error: 'Pick who this streak is for' };
  if (!Number.isFinite(targetDays) || targetDays < 2 || targetDays > 365) {
    return { error: 'Streak length must be between 2 and 365 days' };
  }
  if (!Number.isFinite(rewardPoints) || rewardPoints < 1 || rewardPoints > 1_000_000) {
    return { error: 'Reward must be between 1 and 1,000,000 points' };
  }
  return { title, memberId, targetDays, rewardPoints };
}

router.get('/', handle(async (_req, res, db, after) => {
  const habits = [];
  for (const h of await db.listHabits()) habits.push(await evaluate(db, h));
  res.json({ habits });
}, { lock: true }));

router.post('/', requireParent, handle(async (req, res, db, after) => {
  const v = await validateHabitBody(db, req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  res.status(201).json({ habit: await evaluate(db, await db.createHabit({ ...v, createdBy: req.member.id })) });
}));

router.patch('/:id', requireParent, handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  const v = await validateHabitBody(db, {
    title: habit.title, memberId: habit.member_id,
    targetDays: habit.target_days, rewardPoints: habit.reward_points,
    ...req.body,
  });
  if (v.error) return res.status(400).json({ error: v.error });
  // Reassigning a habit mid-streak restarts it — the streak is personal.
  const fields = { title: v.title, member_id: v.memberId, target_days: v.targetDays, reward_points: v.rewardPoints };
  if (v.memberId !== habit.member_id) {
    Object.assign(fields, { streak_count: 0, last_checkin: null, state: 'active', missed_days: null, voided_on: null });
  }
  res.json({ habit: await evaluate(db, await db.updateHabit(habit.id, fields)) });
}));

router.delete('/:id', requireParent, handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  await db.deleteHabit(habit.id);
  res.json({ ok: true });
}));

// The kid's daily tap. Completing the cycle pays the points and rolls into a
// fresh cycle (today stays used up, tomorrow's check-in counts as day 1).
router.post('/:id/checkin', handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  if (habit.member_id !== req.member.id) return res.status(403).json({ error: 'Not your streak' });
  const h = await evaluate(db, habit);
  if (h.state === 'pending') return res.status(409).json({ error: 'Waiting on a parent — forgiveness first, then back to it!' });
  if (h.checkedToday) return res.status(409).json({ error: 'Already done today — see you tomorrow! 🌙' });
  if (h.needsForgiveness) return res.status(409).json({ error: 'You missed a day — ask a parent for forgiveness first 🙏' });

  const t = await today(db);
  const count = h.streak_count + 1;
  if (count >= h.target_days) {
    return res.json({ habit: await evaluate(db, await db.completeHabitCycle(h.id, t)), completed: true });
  }
  res.json({
    habit: await evaluate(db, await db.updateHabit(h.id, {
      streak_count: count, last_checkin: t, voided_on: null,
      best_streak: Math.max(h.best_streak, count),
    })),
    completed: false,
  });
}));

// Kid owns the ask; the miss count is frozen on the request so a slow parent
// can't accidentally let the streak rot into a void while it waits.
router.post('/:id/forgiveness', handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  if (habit.member_id !== req.member.id) return res.status(403).json({ error: 'Not your streak' });
  const h = await evaluate(db, habit);
  if (h.state === 'pending') return res.status(409).json({ error: 'Already asked — hang tight!' });
  if (!h.needsForgiveness) return res.status(409).json({ error: 'Nothing to forgive — keep going!' });
  res.json({ habit: await evaluate(db, await db.updateHabit(h.id, { state: 'pending', missed_days: h.missedDays })) });
}));

// Forgive: the streak survives — last_checkin becomes yesterday, so today's
// check-in continues the run as if the missed days never happened.
router.post('/:id/forgive', requireParent, handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  if (habit.state !== 'pending') return res.status(409).json({ error: 'No forgiveness pending' });
  const yesterday = dayBefore(await today(db));
  const note = String((req.body || {}).note || '').trim().slice(0, 300) || null;
  res.json({ habit: await evaluate(db, await db.updateHabit(habit.id, {
    state: 'active', missed_days: null, last_checkin: yesterday, decision_note: note,
  })) });
}));

// Deny: streak restarts from zero. The kid can check in again right away.
router.post('/:id/deny', requireParent, handle(async (req, res, db, after) => {
  const habit = await loadHabit(req, res, db);
  if (!habit) return;
  if (habit.state !== 'pending') return res.status(409).json({ error: 'No forgiveness pending' });
  const note = String((req.body || {}).note || '').trim().slice(0, 300) || null;
  res.json({ habit: await evaluate(db, await db.updateHabit(habit.id, {
    state: 'active', missed_days: null, streak_count: 0, last_checkin: null, voided_on: await today(db), decision_note: note,
  })) });
}));

module.exports = router;
