/**
 * starter.js — a few ordinary jobs a new household can add with one tap.
 * Offered (never added automatically), so a household stays empty, and able
 * to import an export, until a parent says yes.
 */

'use strict';

const JOBS = [
  { title: 'Make your bed', description: 'Before breakfast.', rewardType: 'points', rewardAmount: 5 },
  { title: 'Set the table', description: 'Plates, cups and cutlery for everyone.', rewardType: 'points', rewardAmount: 10 },
  { title: 'Empty the dishwasher', description: 'Put everything away where it lives.', rewardType: 'points', rewardAmount: 15 },
  { title: 'Take out the trash and recycling', description: 'Swap in fresh bags, too.', rewardType: 'points', rewardAmount: 15 },
  { title: 'Tidy your room', description: 'Floor clear, things put away.', rewardType: 'points', rewardAmount: 20, proofRequired: true },
  { title: 'Water the plants', description: '', rewardType: 'points', rewardAmount: 10 },
  { title: 'Mow the lawn', description: 'Needs a grown-up nearby.', rewardType: 'money', rewardAmount: 1000, needsSupervision: true },
  { title: 'Wash the car', description: 'Inside and out.', rewardType: 'money', rewardAmount: 800, needsSupervision: true },
];

/** Add the starter jobs for a parent; only to a board that has no jobs yet. Returns how many were added. */
async function addStarterJobs(db, memberId) {
  if ((await db.listChores()).length) return 0;
  for (const job of JOBS) await db.createChore({ ...job, createdBy: memberId });
  return JOBS.length;
}

module.exports = { JOBS, addStarterJobs };
