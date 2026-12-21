/* Chore Board frontend — no-build vanilla JS.
*/

'use strict';

// ─── State ───────────────────────────────────────────────────────────────────

const S = {
  me: null,           // { member, balances, pending?, household }
  chores: [],
  habits: [],
  members: [],
  ledger: [],
  redemptions: [],
};

const isParent = () => S.me?.member?.role === 'parent';
const CUR = () => S.me?.household?.currency || '$';

const EMOJIS = ['🙂','😎','🦖','🦄','🐯','🐸','🐼','🦊','🐨','🐵','🦁','🐷','🤖','👻','🐙','🦉','🐝','🐢','🌟','⚡','🍕','🎮','⚽','🎨'];

// ─── Tiny helpers ────────────────────────────────────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function money(cents) {
  return `${CUR()}${(cents / 100).toFixed(2)}`;
}

function mediaUrl(choreId, mediaId) {
  return `/api/chores/${choreId}/media/${mediaId}`;
}

function reward(chore) {
  return chore.reward_type === 'money'
    ? { amount: money(chore.reward_amount), unit: 'cash' }
    : { amount: `★${chore.reward_amount}`, unit: 'points' };
}

function ago(ts) {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// ─── Time limits ─────────────────────────────────────────────────────────────
// Mirrors deadlineOf() on the server: hard stop (due_at) always applies,
// a relative limit (limit_hours) only starts ticking once the job is claimed.

function deadlineOf(c) {
  if (c.due_at) return c.due_at;
  if (c.limit_hours && c.claimed_at) return c.claimed_at + c.limit_hours * 3600_000;
  return null;
}

const isExpired = (c) => {
  const d = deadlineOf(c);
  return d != null && d < Date.now() && ['open', 'claimed'].includes(c.status);
};

function timeLeft(deadline) {
  const s = Math.floor((deadline - Date.now()) / 1000);
  if (s < 60) return 'less than a minute';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function dueLabel(ts) {
  const dt = new Date(ts);
  const sameYear = dt.getFullYear() === new Date().getFullYear();
  return dt.toLocaleString([], {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
    hour: 'numeric', minute: '2-digit',
  });
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

let privacyInfo = null; // { version, title } when the operator set a privacy page

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    // A session that ended while the app was open: back to the sign-in screen.
    if (res.status === 401 && !path.startsWith('/api/auth/')) showSignIn();
    if (res.status === 403 && data.code === 'suspended') showSuspended(data);
    if (res.status === 403 && data.code === 'privacy_required') showPrivacyRequired();
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code });
  }
  if (path === '/api/auth/state') privacyInfo = data.privacy || null;
  return data;
}

async function act(promise, okMsg) {
  try {
    await promise;
    if (okMsg) toast(okMsg);
    await refresh();
  } catch (err) {
    toast(err.message);
  }
}

// ─── Data loading ────────────────────────────────────────────────────────────

async function refresh() {
  const [me, chores, habits, members, ledger, redemptions] = await Promise.all([
    api('/api/me'),
    api('/api/chores'),
    api('/api/habits'),
    api('/api/members'),
    api('/api/ledger'),
    api('/api/redemptions'),
  ]);
  S.me = me;
  S.chores = chores.chores;
  S.habits = habits.habits;
  S.members = members.members;
  S.ledger = ledger.entries;
  S.redemptions = redemptions.redemptions;
  S.devices = me.member.role === 'parent' ? (await api('/api/devices')).devices : [];
  renderAll();
}

// ─── Board view ──────────────────────────────────────────────────────────────

function limitLabel(rawHours) {
  const hours = Math.round(rawHours); // extensions can leave fractional hours
  return hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? '' : 's'}` : `${hours} hour${hours === 1 ? '' : 's'}`;
}

// Countdown / due-date chip for a job with a time limit. Nothing for jobs
// without one, or once the job is finished (done/approved).
function deadlineBadge(c) {
  if (!['open', 'claimed'].includes(c.status)) return '';
  if (isExpired(c)) return '<span class="badge expired">⏰ Time’s up</span>';
  const d = deadlineOf(c);
  if (d) {
    const warn = d - Date.now() < 3600_000 ? ' warn' : '';
    const what = c.status === 'claimed' ? '⏳' : '🗓️';
    return `<span class="badge deadline${warn}">${what} ${timeLeft(d)} left${c.due_at ? ` · by ${dueLabel(c.due_at)}` : ''}</span>`;
  }
  // Open job with a relative limit — the clock starts when someone claims it.
  if (c.limit_hours) return `<span class="badge deadline">⏱️ ${limitLabel(c.limit_hours)} once started</span>`;
  return '';
}

// The one evolving "latest note" left by Claim/Done/Unclaim/Extend/Approve.
function noteBannerHtml(c) {
  if (!c.note) return '';
  const author = S.members.find((m) => m.id === c.note_by);
  const who = c.note_by === S.me.member.id ? 'You' : (author ? author.name : 'Someone');
  return `<div class="note-banner">💬 <span class="who">${esc(who)}:</span>${esc(c.note)}</div>`;
}

// The kid's "ask for a different reward" filed at Done time — shown until
// the parent approves (which resolves it one way or another).
function rewardAskHtml(c) {
  if (c.requested_reward_amount == null) return '';
  const orig = reward(c).amount;
  const ask = c.requested_reward_type === 'money' ? money(c.requested_reward_amount) : `★${c.requested_reward_amount}`;
  return `<div class="reward-ask">🙋 Asked for ${ask} instead of <span class="orig">${orig}</span>${c.reward_request_note ? ` — “${esc(c.reward_request_note)}”` : ''}</div>`;
}

function ticketHtml(c) {
  const r = reward(c);
  const meId = S.me.member.id;
  const mine = c.claimed_by === meId;
  const expired = isExpired(c);
  const statusLabel = { open: 'Up for grabs', claimed: 'In progress', done: 'Awaiting review', approved: 'Done ✓' }[c.status];

  const badges = [
    `<span class="badge status-${c.status}">${statusLabel}</span>`,
    c.self_reported ? '<span class="badge self-reported">🙋 Self-reported</span>' : '',
    c.needs_supervision ? '<span class="badge supervision">🧑‍🍳 Grown-up needed</span>' : '',
    c.proof_required && c.status !== 'approved' ? '<span class="badge proof">📸 Proof needed</span>' : '',
    deadlineBadge(c),
  ].join('');

  const postMedia = (c.media || []).filter((m) => m.role !== 'proof');
  const proofMedia = (c.media || []).filter((m) => m.role === 'proof');

  const who = c.self_reported
    ? `<div class="ticket-meta">${esc(c.claimed_by_avatar || '')} ${mine ? 'You' : esc(c.claimed_by_name)} did this on their own · ${ago(c.created_at)}</div>`
    : c.claimed_by
    ? `<div class="ticket-meta">${esc(c.claimed_by_avatar || '')} ${mine ? 'You' : esc(c.claimed_by_name)} · ${c.status === 'approved' ? 'finished ' + ago(c.approved_at) : 'picked up ' + ago(c.claimed_at)}</div>`
    : `<div class="ticket-meta">posted ${ago(c.created_at)} by ${esc(c.created_by_name || '?')}</div>`;

  const note = c.review_note && c.status === 'claimed'
    ? `<div class="review-note">↩️ Sent back: ${esc(c.review_note)}</div>` : '';

  const expiredNote = expired && !isParent()
    ? `<div class="expired-note">⏰ ${c.status === 'claimed' && mine
        ? 'Oh no, time ran out on this one! Ask a parent to give you more time or put it back on the board.'
        : 'This one’s past its time — a parent needs to give it more time first.'}</div>` : '';

  const thumb = (m) => m.kind === 'image'
    ? `<img src="${mediaUrl(c.id, m.id)}" alt="" loading="lazy" data-action="media" data-kind="image" data-chore="${c.id}" data-id="${m.id}">`
    : `<div class="vid" data-action="media" data-kind="video" data-chore="${c.id}" data-id="${m.id}">
         <video src="${mediaUrl(c.id, m.id)}" preload="metadata" muted playsinline></video><span>▶</span></div>`;

  const mediaStrip = postMedia.length
    ? `<div class="ticket-media">${postMedia.map(thumb).join('')}</div>` : '';

  // Parent-defined steps: read-only for everyone, tappable for the claimer
  // while the job is theirs. Every step must be ticked before "I'm finished".
  const steps = c.checklist ? JSON.parse(c.checklist) : null;
  const canTick = mine && c.status === 'claimed' && !expired;
  const stepsLeft = steps ? steps.filter((s) => !s.d).length : 0;
  const checklistHtml = steps ? `<div class="steps">${steps.map((s, i) => canTick
    ? `<button class="step ${s.d ? 'on' : ''}" data-action="step" data-id="${c.id}" data-idx="${i}">
         <span class="box">${s.d ? '✓' : ''}</span><span class="txt">${esc(s.t)}</span></button>`
    : `<div class="step ro ${s.d ? 'on' : ''}">
         <span class="box">${s.d ? '✓' : ''}</span><span class="txt">${esc(s.t)}</span></div>`
  ).join('')}</div>` : '';

  // Proof of work: the claimer adds shots while the job is theirs (camera or
  // gallery); everyone in the family sees them; parents review from them.
  const canAddProof = mine && ['claimed', 'done'].includes(c.status) && !expired;
  const canRmProof = isParent() || canAddProof;
  const proofBox = (proofMedia.length || canAddProof) ? `
    <div class="proof-box">
      <div class="proof-label">📸 Proof of work${c.proof_required ? ' <span class="req">required</span>' : ''}</div>
      ${proofMedia.length ? `<div class="ticket-media">${proofMedia.map((m) =>
        `<span class="pm">${thumb(m)}${canRmProof ? `<button class="pm-rm" data-action="proof-rm" data-chore="${c.id}" data-id="${m.id}" title="Remove">✕</button>` : ''}</span>`
      ).join('')}</div>` : ''}
      ${canAddProof ? `
        ${c.proof_required && !proofMedia.length ? '<div class="proof-hint">Show off your work — add at least one shot to finish!</div>' : ''}
        <div class="proof-actions">
          <button class="btn ghost small" data-action="proof-photo" data-id="${c.id}">📷 Take photo</button>
          <button class="btn ghost small" data-action="proof-video" data-id="${c.id}">🎥 Take video</button>
          <button class="btn ghost small" data-action="proof-pick" data-id="${c.id}">🖼️ Gallery</button>
        </div>` : ''}
    </div>` : '';

  const a = [];
  if (c.status === 'open') {
    if (!expired) a.push(btn('claim', 'I’ll do it!', c.id, ''));
    else if (isParent()) a.push(btn('extend', '⏰ Give more time', c.id, ''));
    if (S.me.household.shareLinks) a.push(btn('share', '📤 Share', c.id, 'ghost small'));
    if (isParent()) { a.push(btn('edit', 'Edit', c.id, 'ghost small')); a.push(btn('delete', 'Delete', c.id, 'ghost small')); }
  } else if (c.status === 'claimed') {
    if (mine && !expired) {
      const blocked = (c.proof_required && !proofMedia.length) || stepsLeft > 0;
      a.push(`<button class="btn money" data-action="done" data-id="${c.id}" ${blocked ? 'disabled' : ''}>I’m finished! ✔</button>`);
      a.push(btn('unclaim', 'Give back', c.id, 'ghost small'));
    }
    if (isParent()) {
      if (expired) a.push(btn('extend', '⏰ Give more time', c.id, ''));
      if (!mine || expired) a.push(btn('unclaim', expired ? 'Put back on board' : 'Release', c.id, 'ghost small'));
      a.push(btn('approve', 'Approve now', c.id, 'money small'));
      a.push(btn('delete', 'Delete', c.id, 'ghost small'));
    }
  } else if (c.status === 'done') {
    if (isParent()) {
      const askAmt = c.requested_reward_amount != null
        ? (c.requested_reward_type === 'money' ? money(c.requested_reward_amount) : `★${c.requested_reward_amount}`)
        : r.amount;
      a.push(btn('approve', `Approve · pay ${askAmt}`, c.id, 'money'));
      a.push(btn('sendback', 'Send back', c.id, 'ghost'));
    } else if (mine) a.push('<span class="badge status-done">⏳ waiting for a parent</span>');
  } else if (c.status === 'approved' && isParent()) {
    a.push(btn('repost', 'Post it again', c.id, 'ghost small'));
  }

  return `
    <article class="ticket ${c.reward_type} status-${c.status}">
      <div class="ticket-main">
        <h3 class="ticket-title">${esc(c.title)}</h3>
        ${c.description ? `<div class="ticket-desc">${esc(c.description)}</div>` : ''}
        ${checklistHtml}
        ${mediaStrip}
        <div class="badges">${badges}</div>
        ${note}
        ${expiredNote}
        ${rewardAskHtml(c)}
        ${noteBannerHtml(c)}
        ${proofBox}
        ${who}
        ${a.length ? `<div class="ticket-actions">${a.join('')}</div>` : ''}
      </div>
      <div class="stub"><span class="amount">${r.amount}</span><span class="unit">${r.unit}</span></div>
    </article>`;
}

function btn(action, label, id, cls) {
  return `<button class="btn ${cls}" data-action="${action}" data-id="${id}">${label}</button>`;
}

function section(label, list, emptyMsg) {
  if (!list.length && !emptyMsg) return '';
  const body = list.length
    ? list.map(ticketHtml).join('')
    : `<div class="empty"><span class="big">🌤️</span>${emptyMsg}</div>`;
  return `<div class="section-label">${label} <span class="count">${list.length}</span></div>${body}`;
}

// ─── Streaks (habits) ────────────────────────────────────────────────────────

function habitCard(h) {
  const mineH = h.member_id === S.me.member.id;
  const pct = Math.min(100, Math.round((h.streak_count / h.target_days) * 100));

  let note = '', actions = [];
  if (h.state === 'pending') {
    note = mineH
      ? '<div class="habit-note wait">🙏 Forgiveness asked — waiting for a parent…</div>'
      : `<div class="habit-note wait">🙏 Asked for forgiveness (missed ${h.missed_days} day${h.missed_days === 1 ? '' : 's'})</div>`;
    if (isParent()) {
      actions.push(btn('habit-forgive', '💛 Forgive', h.id, 'money small'));
      actions.push(btn('habit-deny', 'Start over', h.id, 'ghost small'));
    }
  } else if (h.needsForgiveness) {
    note = `<div class="habit-note miss">😬 Missed ${h.missedDays} day${h.missedDays === 1 ? '' : 's'}!${mineH ? ' Ask for forgiveness to keep your streak.' : ''}</div>`;
    if (mineH) actions.push(btn('habit-ask', '🙏 Ask forgiveness', h.id, 'small'));
  } else if (h.checkedToday) {
    note = '<div class="habit-note ok">✅ Done today — see you tomorrow!</div>';
  } else if (mineH) {
    if (h.voided_on && h.streak_count === 0) note = '<div class="habit-note miss">💔 Streak lost — start fresh today!</div>';
    actions.push(btn('habit-checkin', '✓ Did it today!', h.id, 'money small'));
  }
  if (isParent()) {
    actions.push(btn('habit-edit', 'Edit', h.id, 'ghost small'));
    actions.push(btn('habit-delete', 'Delete', h.id, 'ghost small'));
  }

  const stats = [
    h.best_streak ? `best ${h.best_streak}` : '',
    h.completions ? `${h.completions}× completed` : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="habit-card">
      <div class="habit-top">
        <span class="em">${mineH ? '🔥' : esc(h.member_avatar)}</span>
        <div class="grow">
          <div class="t">${esc(h.title)}${mineH ? '' : ` <span class="habit-who">${esc(h.member_name)}</span>`}</div>
          <div class="s">🔥 day ${h.streak_count} of ${h.target_days} · win ★${h.reward_points}${stats ? ' · ' + stats : ''}</div>
        </div>
      </div>
      <div class="hprog"><div class="hprog-fill" style="width:${pct}%"></div></div>
      ${note}
      ${actions.length ? `<div class="ticket-actions">${actions.join('')}</div>` : ''}
    </div>`;
}

function renderStreaks() {
  // Kids see their own streaks; parents see everyone's.
  const habits = isParent() ? S.habits : S.habits.filter((h) => h.member_id === S.me.member.id);
  if (!habits.length && !isParent()) return '';
  const add = isParent() ? '<button class="btn ghost small" data-action="habit-new">➕ New streak</button>' : '';
  const body = habits.length
    ? habits.map(habitCard).join('')
    : '<div class="empty"><span class="big">🔥</span>No streaks yet — start a daily habit for someone!</div>';
  return `<div class="section-label">🔥 Streaks <span class="count">${habits.length}</span>${add}</div>${body}`;
}

function renderBoard() {
  const meId = S.me.member.id;
  const open = S.chores.filter((c) => c.status === 'open');
  const mine = S.chores.filter((c) => c.status === 'claimed' && c.claimed_by === meId);
  const review = S.chores.filter((c) => c.status === 'done');
  const others = S.chores.filter((c) => c.status === 'claimed' && c.claimed_by !== meId);

  const openCash = open.filter((c) => c.reward_type === 'money').reduce((s, c) => s + c.reward_amount, 0);
  const openPts = open.filter((c) => c.reward_type === 'points').reduce((s, c) => s + c.reward_amount, 0);

  let html = S.me.household.isOwner && !S.me.household.timeZone
    ? `<button type="button" class="btn ghost zone-notice" data-action="household">🕒 Streak days are counted in UTC. Set your time zone</button>`
    : '';
  html += exportReminderHtml();
  html += renderStreaks();
  if (openCash || openPts) {
    html += `<div class="board-totals">
      ${openCash ? `<div class="total money"><span class="v">${money(openCash)}</span><span class="l">cash up for grabs</span></div>` : ''}
      ${openPts ? `<div class="total points"><span class="v">★${openPts}</span><span class="l">points up for grabs</span></div>` : ''}
    </div>`;
  }
  if (isParent() && review.length) html += section('🔍 Needs your review', review);
  if (mine.length) html += section('💪 My jobs', mine);
  if (!isParent() && review.filter((c) => c.claimed_by === meId).length) {
    html += section('⏳ Waiting for review', review.filter((c) => c.claimed_by === meId));
  }
  if (isParent() && S.me.household.starterJobs && !S.chores.length) {
    html += `<div class="empty"><span class="big">✨</span>New here? Add a few everyday jobs to start with.
      <button type="button" class="btn" data-action="starter-jobs">Add starter jobs</button></div>`;
  }
  html += section('📋 Up for grabs', open, isParent() ? 'Nothing posted — hit “Post a job”!' : 'No jobs right now. Check back soon!');
  if (others.length) html += section('🏃 Being worked on', others);

  $('#view-board').innerHTML = html;
}

// ─── Done view (finished jobs: mine vs everyone else's) ─────────────────────

function renderDone() {
  const meId = S.me.member.id;
  const finished = S.chores.filter((c) => c.status === 'approved');
  const mine = finished.filter((c) => c.claimed_by === meId).slice(0, 30);
  const others = finished.filter((c) => c.claimed_by !== meId).slice(0, 30);

  let html = '';
  if (!finished.length) {
    html = '<div class="empty"><span class="big">🏁</span>No finished jobs yet — they land here once a parent approves them.</div>';
  } else {
    if (mine.length) html += section('✅ My finished jobs', mine);
    if (others.length) html += section('👪 Finished by others', others);
  }

  $('#view-done').innerHTML = html;
}

// ─── My stuff view ───────────────────────────────────────────────────────────

function renderMine() {
  const b = S.me.balances;
  const myReds = S.redemptions.filter((r) => r.member_id === S.me.member.id);

  const historyRows = S.ledger.map((e) => {
    const isPts = e.kind === 'points';
    const amt = isPts
      ? `<span class="amt ${e.amount < 0 ? 'neg' : 'pts'}">${e.amount > 0 ? '+' : ''}${e.amount}★</span>`
      : `<span class="amt ${e.amount < 0 ? 'neg' : 'pos'}">${e.amount > 0 ? '+' : '−'}${money(Math.abs(e.amount))}</span>`;
    return `<div class="row-card"><span class="em">${e.amount >= 0 ? '🪙' : (isPts ? '🎁' : '💸')}</span>
      <div class="grow"><div class="t">${esc(e.note || e.chore_title || 'Entry')}</div>
      <div class="s">${ago(e.created_at)}</div></div>${amt}</div>`;
  }).join('');

  const redRows = myReds.map((r) => {
    const icon = { pending: '⏳', approved: '✅', declined: '🚫' }[r.status];
    return `<div class="row-card"><span class="em">${icon}</span>
      <div class="grow"><div class="t">${esc(r.wish || 'Reward')}</div>
      <div class="s">${r.status} · ${ago(r.created_at)}</div>
      ${r.decision_note ? `<div class="note-banner">💬 ${esc(r.decision_note)}</div>` : ''}</div>
      <span class="amt pts">${r.points}★</span></div>`;
  }).join('');

  $('#view-mine').innerHTML = `
    <div class="balance-row">
      <div class="balance-card money">
        <div class="label">Cash owed to me</div>
        <div class="value">${money(b.moneyCents)}</div>
      </div>
      <div class="balance-card points">
        <div class="label">My points</div>
        <div class="value">★${b.points}</div>
        <button class="btn points small" data-action="redeem" ${b.points < 1 ? 'disabled' : ''}>Redeem</button>
      </div>
    </div>
    ${myReds.length ? `<div class="section-label">🎁 My redemption requests</div>${redRows}` : ''}
    <div class="section-label">📜 History</div>
    ${historyRows || '<div class="empty"><span class="big">🌱</span>Claim a chore to start earning!</div>'}`;
}

// ─── Family view ─────────────────────────────────────────────────────────────

function renderFamily() {
  const pendingReds = S.redemptions.filter((r) => r.status === 'pending');
  const pendingForg = S.habits.filter((h) => h.state === 'pending');

  let approvals = '';
  if (isParent() && pendingForg.length) {
    approvals += `<div class="section-label">🙏 Forgiveness requests <span class="count">${pendingForg.length}</span></div>` +
      pendingForg.map((h) => `
        <div class="row-card"><span class="em">${esc(h.member_avatar)}</span>
          <div class="grow"><div class="t">${esc(h.member_name)} missed “${esc(h.title)}”</div>
          <div class="s">${h.missed_days} day${h.missed_days === 1 ? '' : 's'} missed · streak at day ${h.streak_count} of ${h.target_days}</div></div>
          <div class="roster-actions">
            <button class="btn money small" data-action="habit-forgive" data-id="${h.id}">💛 Forgive</button>
            <button class="btn ghost small" data-action="habit-deny" data-id="${h.id}">Start over</button>
          </div></div>`).join('');
  }
  if (isParent() && pendingReds.length) {
    approvals += `<div class="section-label">🎁 Redemption requests <span class="count">${pendingReds.length}</span></div>` +
      pendingReds.map((r) => `
        <div class="row-card"><span class="em">${esc(r.member_avatar)}</span>
          <div class="grow"><div class="t">${esc(r.member_name)} wants: ${esc(r.wish || 'a reward')}</div>
          <div class="s">${r.points} points · ${ago(r.created_at)}</div></div>
          <div class="roster-actions">
            <button class="btn money small" data-action="red-approve" data-id="${r.id}">Grant</button>
            <button class="btn ghost small" data-action="red-decline" data-id="${r.id}">Decline</button>
          </div></div>`).join('');
  }

  const roster = S.members.map((m) => {
    const self = m.id === S.me.member.id;
    const controls = isParent() ? `
      <div class="roster-actions">
        ${!self && m.moneyCents > 0 ? `<button class="btn small" data-action="payout" data-id="${m.id}">Pay out</button>` : ''}
        <button class="btn ghost small" data-action="roster-history" data-id="${m.id}">History</button>
        ${m.role === 'kid' ? `<button class="btn ghost small" data-action="access" data-id="${m.id}">Access</button>` : ''}
        ${mayReset(m) ? `<button class="btn ghost small" data-action="reset-link" data-id="${m.id}">Reset password</button>` : ''}
        ${mayRemove(m) ? `<button class="btn ghost small" data-action="remove-member" data-id="${m.id}">Remove</button>` : ''}
        ${!self && S.me.household.isOwner ? `<button class="btn ghost small" data-action="toggle-role" data-id="${m.id}" data-role="${m.role}">
          ${m.role === 'parent' ? 'Make kid' : 'Make parent'}</button>` : ''}
      </div>` : '';
    return `<div class="row-card"><span class="em">${esc(m.avatar)}</span>
      <div class="grow"><div class="t">${esc(m.name)}${self ? ' (you)' : ''} <span class="role-chip ${m.role}">${m.role}</span></div>
      <div class="s">${m.choresDone} chores done · owed ${money(m.moneyCents)} · ★${m.points}</div></div>
      ${controls}</div>
      <div class="roster-history" id="rh-${m.id}" hidden></div>`;
  }).join('');

  $('#view-family').innerHTML = `${approvals}<div class="section-label">🏠 The family</div>${roster}
    ${isParent() ? renderDevices() + `
      <button type="button" class="btn ghost wide" data-action="add-kid">➕ Add a kid</button>
      <button type="button" class="btn ghost wide" data-action="invite">✉️ Invite someone</button>` : ''}`;
}

function renderChrome() {
  $('#chipEmoji').textContent = S.me.member.avatar;
  $('#chipName').textContent = S.me.member.name.split(' ')[0];
  $('#fabPost').classList.toggle('show', isParent());
  $('#fabSelfReport').classList.add('show');

  const p = S.me.pending || { chores: 0, redemptions: 0, forgiveness: 0 };
  setBadge('#badgeBoard', isParent() ? p.chores : 0);
  setBadge('#badgeFamily', isParent() ? (p.redemptions + (p.forgiveness || 0)) : 0);
}

function setBadge(sel, n) {
  const el = $(sel);
  el.textContent = n;
  el.classList.toggle('show', n > 0);
}

function renderAll() {
  renderChrome();
  renderKidBanner();
  renderBoard();
  renderDone();
  renderMine();
  renderFamily();
}

// ─── Modals ──────────────────────────────────────────────────────────────────

function openModal(html, onSubmit) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal">${html}</div></div>`;
  const backdrop = $('.modal-backdrop', root);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
  $('[data-close]', root)?.addEventListener('click', closeModal);
  $('form', root)?.addEventListener('submit', (e) => { e.preventDefault(); onSubmit?.(e.target); });
  return root;
}

function closeModal() { $('#modalRoot').innerHTML = ''; }

// Downscale photos in the browser (max 1600px, JPEG) — fast uploads, small
// storage, and keeps the share page's og:image within crawler size limits.
// GIFs (animation) and videos pass through untouched.
async function prepUpload(file) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    if (scale === 1 && file.size < 600 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob || file;
  } catch { return file; }
}

async function uploadMedia(choreId, file, endpoint = 'media') {
  const body = await prepUpload(file);
  const res = await fetch(`/api/chores/${choreId}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': body.type || file.type },
    body,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Upload failed (${res.status})`);
  }
}

// Proof capture: a throwaway file input does the work — with `capture` set,
// mobile browsers open the camera directly; on desktop it falls back to the
// regular file picker. mode: 'photo' | 'video' | 'pick' (gallery).
function addProof(choreId, mode) {
  const input = document.createElement('input');
  input.type = 'file';
  if (mode === 'photo') { input.accept = 'image/*'; input.setAttribute('capture', 'environment'); }
  else if (mode === 'video') { input.accept = 'video/*'; input.setAttribute('capture', 'environment'); }
  else input.accept = 'image/*,video/*';
  input.addEventListener('change', async () => {
    const f = input.files[0];
    if (!f) return;
    if (f.type.startsWith('video/') && f.size > MAX_VIDEO_MB * 1024 * 1024) {
      return toast(`Video too big (max ${MAX_VIDEO_MB} MB)`);
    }
    toast('Uploading proof… ⏳');
    try {
      await uploadMedia(choreId, f, 'proof');
      toast('Proof added! 📸');
    } catch (err) {
      toast(err.message);
    }
    await refresh().catch(() => {});
  });
  input.click();
}

const MAX_ATTACHMENTS = 4;
const MAX_VIDEO_MB = 60;

// Distinct past chore titles (case-insensitive, most recent wins) — backs
// the title autofill datalist in choreModal.
function pastChoreTitles() {
  const seen = new Map();
  const sorted = [...S.chores].sort((a, b) => b.created_at - a.created_at);
  for (const c of sorted) {
    const key = c.title.trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, c);
  }
  return seen;
}

// datetime-local wants a LOCAL "YYYY-MM-DDTHH:MM" string, not ISO/UTC.
function dtLocalValue(ts) {
  const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function choreModal(existing) {
  const c = existing || { title: '', description: '', reward_type: 'money', reward_amount: 100, needs_supervision: 0 };
  let rewardType = c.reward_type;
  const isMoney = () => rewardType === 'money';
  let expMode = c.due_at ? 'fixed' : (c.limit_hours ? 'relative' : 'none');
  const limitH = Math.round(c.limit_hours) || 24; // whole hours — the input is step=1
  const pending = [];                       // File objects picked but not yet uploaded
  // Existing POSTING attachments (edit mode) — proof shots aren't edited here.
  let kept = (c.media || []).filter((m) => m.role !== 'proof');

  const root = openModal(`
    <h2>${existing ? '✏️ Edit job' : '📌 Post a job'}</h2>
    <form>
      <div class="field"><label>What needs doing?</label>
        <input type="text" name="title" required maxlength="120" placeholder="Mow the lawn" value="${esc(c.title)}"
          ${existing ? '' : 'list="titleSuggestions"'}>
        ${existing ? '' : `<datalist id="titleSuggestions">${[...pastChoreTitles().values()].slice(0, 30)
          .map((pc) => `<option value="${esc(pc.title)}">`).join('')}</datalist>`}</div>
      <div class="field"><label>Details (optional)</label>
        <textarea name="description" maxlength="1000" placeholder="Front and back, bag the clippings.">${esc(c.description)}</textarea></div>
      ${existing ? '' : `<div class="field"><label>Assign to (optional)</label>
        <select name="assignTo">
          <option value="">Open to anyone</option>
          ${S.members.map((m) => `<option value="${m.id}">${esc(m.avatar)} ${esc(m.name)}</option>`).join('')}
        </select></div>`}
      <div class="field"><label>Reward</label>
        <div class="seg">
          <button type="button" class="money ${isMoney() ? 'on' : ''}" data-rt="money">💵 Cash</button>
          <button type="button" class="points ${isMoney() ? '' : 'on'}" data-rt="points">⭐ Points</button>
        </div></div>
      <div class="field"><label id="amtLabel">${isMoney() ? `Amount (${CUR()})` : 'Points'}</label>
        <input type="number" name="amount" required min="0.01" step="any"
          value="${isMoney() ? (c.reward_amount / 100) : c.reward_amount}"></div>
      <label class="check-row"><input type="checkbox" name="supervision" ${c.needs_supervision ? 'checked' : ''}>
        <span>🧑‍🍳 Needs a grown-up<span class="hint">A parent must supervise or help with this one</span></span></label>
      <label class="check-row"><input type="checkbox" name="proof" ${c.proof_required ? 'checked' : ''}>
        <span>📸 Proof required<span class="hint">A photo or video of the finished work must be attached before marking it done</span></span></label>
      <div class="field"><label>Checklist (optional — one step per line, ticked off before finishing)</label>
        <textarea name="checklist" maxlength="1600" placeholder="Mow the lawn&#10;Collect the lawn bag&#10;Put the bag on the curb">${c.checklist ? esc(JSON.parse(c.checklist).map((s) => s.t).join('\n')) : ''}</textarea></div>
      <div class="field"><label>Time limit (optional)</label>
        <div class="seg">
          <button type="button" class="claim ${expMode === 'none' ? 'on' : ''}" data-exp="none">😌 No rush</button>
          <button type="button" class="claim ${expMode === 'relative' ? 'on' : ''}" data-exp="relative">⏱️ Once started</button>
          <button type="button" class="claim ${expMode === 'fixed' ? 'on' : ''}" data-exp="fixed">🗓️ By date</button>
        </div></div>
      <div class="field exp-relative" ${expMode === 'relative' ? '' : 'hidden'}><label>Finish within (after it’s claimed)</label>
        <div class="inline-inputs">
          <input type="number" name="limitVal" min="1" max="720" step="1"
            value="${limitH % 24 === 0 ? limitH / 24 : limitH}">
          <select name="limitUnit">
            <option value="hours" ${limitH % 24 === 0 ? '' : 'selected'}>hours</option>
            <option value="days" ${limitH % 24 === 0 ? 'selected' : ''}>days</option>
          </select></div></div>
      <div class="field exp-fixed" ${expMode === 'fixed' ? '' : 'hidden'}><label>Must be done by</label>
        <input type="datetime-local" name="dueAt" value="${c.due_at ? dtLocalValue(c.due_at) : ''}"></div>
      <div class="field"><label>Photos or a short video (optional, max ${MAX_ATTACHMENTS})</label>
        <input type="file" name="mediaFiles" accept="image/*,video/*" multiple>
        <div class="media-pending"></div></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn money">${existing ? 'Save' : 'Post it'}</button>
      </div>
    </form>`, async (form) => {
    const rawAmt = Number(form.amount.value);
    let limitHours = null, dueAt = null;
    if (expMode === 'relative') {
      limitHours = Number(form.limitVal.value) * (form.limitUnit.value === 'days' ? 24 : 1);
    } else if (expMode === 'fixed') {
      if (!form.dueAt.value) return toast('Pick a due date and time');
      dueAt = new Date(form.dueAt.value).getTime();
    }
    const body = {
      title: form.title.value,
      description: form.description.value,
      rewardType,
      rewardAmount: isMoney() ? Math.round(rawAmt * 100) : Math.round(rawAmt),
      needsSupervision: form.supervision.checked,
      proofRequired: form.proof.checked,
      checklist: form.checklist.value.split('\n').map((s) => s.trim()).filter(Boolean),
      limitHours,
      dueAt,
      assignTo: !existing && form.assignTo && form.assignTo.value ? Number(form.assignTo.value) : null,
    };
    const files = pending.slice();
    closeModal();
    if (files.length) toast('Uploading… ⏳');
    try {
      const resp = existing
        ? await api(`/api/chores/${existing.id}`, { method: 'PATCH', body })
        : await api('/api/chores', { method: 'POST', body });
      for (const f of files) await uploadMedia(resp.chore.id, f);
      toast(existing ? 'Job updated' : 'Job posted! 📌');
    } catch (err) {
      toast(err.message);
    }
    await refresh().catch(() => {});
  });

  root.querySelectorAll('[data-rt]').forEach((b) => b.addEventListener('click', () => {
    rewardType = b.dataset.rt;
    root.querySelectorAll('[data-rt]').forEach((x) => x.classList.toggle('on', x === b));
    $('#amtLabel', root).textContent = isMoney() ? `Amount (${CUR()})` : 'Points';
  }));

  root.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => {
    expMode = b.dataset.exp;
    root.querySelectorAll('[data-exp]').forEach((x) => x.classList.toggle('on', x === b));
    $('.exp-relative', root).hidden = expMode !== 'relative';
    $('.exp-fixed', root).hidden = expMode !== 'fixed';
  }));

  // ── Title autofill: retyping an exact past title prefills the rest ─────────
  if (!existing) {
    const titleMap = pastChoreTitles();
    let prefilledFor = null;
    root.querySelector('input[name=title]').addEventListener('input', (e) => {
      const key = e.target.value.trim().toLowerCase();
      if (!key || key === prefilledFor) return;
      const match = titleMap.get(key);
      if (!match) { prefilledFor = null; return; }
      prefilledFor = key;
      rewardType = match.reward_type;
      root.querySelectorAll('[data-rt]').forEach((x) => x.classList.toggle('on', x.dataset.rt === rewardType));
      $('#amtLabel', root).textContent = isMoney() ? `Amount (${CUR()})` : 'Points';
      root.querySelector('input[name=amount]').value = isMoney() ? (match.reward_amount / 100) : match.reward_amount;
      root.querySelector('textarea[name=description]').value = match.description || '';
      root.querySelector('input[name=supervision]').checked = !!match.needs_supervision;
      root.querySelector('input[name=proof]').checked = !!match.proof_required;
      root.querySelector('textarea[name=checklist]').value = match.checklist
        ? JSON.parse(match.checklist).map((s) => s.t).join('\n') : '';
      if (match.due_at) {
        root.querySelector('[data-exp="fixed"]').click();
        root.querySelector('input[name=dueAt]').value = dtLocalValue(match.due_at);
      } else if (match.limit_hours) {
        root.querySelector('[data-exp="relative"]').click();
        const lh = Math.round(match.limit_hours);
        root.querySelector('input[name=limitVal]').value = lh % 24 === 0 ? lh / 24 : lh;
        root.querySelector('select[name=limitUnit]').value = lh % 24 === 0 ? 'days' : 'hours';
      } else {
        root.querySelector('[data-exp="none"]').click();
      }
      toast('Prefilled from last time — change anything below ✨');
    });
  }

  // ── Attachment picking (chips show existing + pending; ✕ removes) ──────────
  const fileInput = root.querySelector('input[name=mediaFiles]');
  const chipBox = $('.media-pending', root);

  function renderChips() {
    chipBox.innerHTML =
      kept.map((m) => `<span class="media-chip">
        ${m.kind === 'image' ? `<img src="${mediaUrl(c.id, m.id)}" alt="">` : '🎬'}
        <button type="button" data-rm-kept="${m.id}" title="Remove">✕</button></span>`).join('') +
      pending.map((f, i) => `<span class="media-chip">
        ${f.type.startsWith('image/') ? `<img src="${URL.createObjectURL(f)}" alt="">` : '🎬'}
        <button type="button" data-rm-pending="${i}" title="Remove">✕</button></span>`).join('');

    chipBox.querySelectorAll('[data-rm-kept]').forEach((b) => b.addEventListener('click', async () => {
      const mid = Number(b.dataset.rmKept);
      try { await api(`/api/chores/${c.id}/media/${mid}`, { method: 'DELETE' }); } catch (err) { return toast(err.message); }
      kept = kept.filter((m) => m.id !== mid);
      renderChips();
    }));
    chipBox.querySelectorAll('[data-rm-pending]').forEach((b) => b.addEventListener('click', () => {
      pending.splice(Number(b.dataset.rmPending), 1);
      renderChips();
    }));
  }

  fileInput.addEventListener('change', () => {
    for (const f of Array.from(fileInput.files)) {
      if (kept.length + pending.length >= MAX_ATTACHMENTS) { toast(`Max ${MAX_ATTACHMENTS} attachments`); break; }
      if (f.type.startsWith('video/') && f.size > MAX_VIDEO_MB * 1024 * 1024) { toast(`Video too big (max ${MAX_VIDEO_MB} MB)`); continue; }
      if (!f.type.startsWith('image/') && !f.type.startsWith('video/')) continue;
      pending.push(f);
    }
    fileInput.value = '';
    renderChips();
  });

  renderChips();
}

// Parent creates or edits a habit streak. Points only — streaks never pay cash.
function habitModal(existing) {
  const h = existing || { title: '', member_id: S.members.find((m) => m.role === 'kid')?.id || S.me.member.id, target_days: 7, reward_points: 25 };
  openModal(`
    <h2>${existing ? '✏️ Edit streak' : '🔥 New streak'}</h2>
    <form>
      <div class="field"><label>The habit</label>
        <input type="text" name="title" required maxlength="120" placeholder="Brush teeth before bed" value="${esc(h.title)}"></div>
      <div class="field"><label>Who's on it?${existing ? ' (changing this restarts the streak)' : ''}</label>
        <select name="member">${S.members.map((m) =>
          `<option value="${m.id}" ${m.id === h.member_id ? 'selected' : ''}>${esc(m.avatar)} ${esc(m.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Days in a row to win</label>
        <input type="number" name="days" required min="2" max="365" step="1" value="${h.target_days}"></div>
      <div class="field"><label>Reward (⭐ points — streaks pay points only)</label>
        <input type="number" name="points" required min="1" step="1" value="${h.reward_points}"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn points">${existing ? 'Save' : 'Start it'}</button>
      </div>
    </form>`, (form) => {
    const body = {
      title: form.title.value,
      memberId: Number(form.member.value),
      targetDays: Number(form.days.value),
      rewardPoints: Number(form.points.value),
    };
    closeModal();
    act(existing
      ? api(`/api/habits/${existing.id}`, { method: 'PATCH', body })
      : api('/api/habits', { method: 'POST', body }),
      existing ? 'Streak updated' : 'Streak started! 🔥');
  });
}

async function checkinHabit(id) {
  try {
    const { habit, completed } = await api(`/api/habits/${id}/checkin`, { method: 'POST' });
    toast(completed
      ? `🎉 STREAK COMPLETE — ★${habit.reward_points} earned! A new round starts tomorrow`
      : `🔥 Day ${habit.streak_count} of ${habit.target_days} — keep it going!`);
    await refresh();
  } catch (err) {
    toast(err.message);
  }
}

function redeemModal() {
  openModal(`
    <h2>🎁 Redeem points</h2>
    <form>
      <div class="field"><label>How many points? (you have ★${S.me.balances.points})</label>
        <input type="number" name="points" required min="1" max="${S.me.balances.points}" step="1" value="${Math.min(10, S.me.balances.points)}"></div>
      <div class="field"><label>What for?</label>
        <input type="text" name="wish" maxlength="200" placeholder="Movie night pick, extra screen time…"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn points">Ask for it</button>
      </div>
    </form>`, (form) => {
    const body = { points: Number(form.points.value), wish: form.wish.value };
    closeModal();
    act(api('/api/redemptions', { method: 'POST', body }), 'Request sent to the parents! 🤞');
  });
}

// Parent adds extra time to a job with a time limit. Counted from the current
// deadline (or from now, if it already passed) — see the /extend route.
function extendModal(id) {
  openModal(`
    <h2>⏰ Give more time</h2>
    <form>
      <div class="field"><label>How much more time?</label>
        <div class="inline-inputs">
          <input type="number" name="val" required min="1" max="720" step="1" value="4">
          <select name="unit"><option value="hours">hours</option><option value="days">days</option></select>
        </div></div>
      <div class="field"><label>Note (optional)</label>
        <input type="text" name="note" maxlength="500" placeholder="Extra day for the rain delay"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Extend</button>
      </div>
    </form>`, (form) => {
    const hours = Number(form.val.value) * (form.unit.value === 'days' ? 24 : 1);
    const body = { hours, note: form.note.value };
    closeModal();
    act(api(`/api/chores/${id}/extend`, { method: 'POST', body }), 'Extra time added ⏰');
  });
}

// Claim/Unclaim/Done/Approve are all small note-aware modals now (see #5 in
// the feature set) instead of 1-tap buttons.

function claimModal(chore) {
  openModal(`
    <h2>💪 Claim “${esc(chore.title)}”</h2>
    <form>
      <div class="field"><label>Note (optional)</label>
        <textarea name="note" maxlength="500" placeholder="I’ll do it after school…"></textarea></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn claim">I’ll do it!</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    closeModal();
    act(api(`/api/chores/${chore.id}/claim`, { method: 'POST', body }), 'It’s yours! 💪');
  });
}

function unclaimModal(chore) {
  const releasing = isParent() && chore.claimed_by !== S.me.member.id;
  const label = releasing ? 'Release' : 'Give back';
  openModal(`
    <h2>↩️ ${label} “${esc(chore.title)}”</h2>
    <form>
      <div class="field"><label>Note (optional)</label>
        <textarea name="note" maxlength="500" placeholder="Ran out of time, couldn’t finish…"></textarea></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn ghost">${label}</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    closeModal();
    act(api(`/api/chores/${chore.id}/unclaim`, { method: 'POST', body }), 'Back on the board');
  });
}

function doneModal(chore) {
  const r = reward(chore);
  const root = openModal(`
    <h2>✔ Finish “${esc(chore.title)}”</h2>
    <form>
      <div class="field"><label>Note (optional)</label>
        <textarea name="note" maxlength="500" placeholder="Anything the parent should know?"></textarea></div>
      <label class="check-row"><input type="checkbox" name="askMore">
        <span>🙋 Ask for a different reward<span class="hint">Posted as ${r.amount} — request more if this took extra effort</span></span></label>
      <div class="field ask-more" hidden>
        <label>New amount (${chore.reward_type === 'money' ? CUR() : 'points'})</label>
        <input type="number" name="askAmount" min="0.01" step="any"
          value="${chore.reward_type === 'money' ? (chore.reward_amount / 100) : chore.reward_amount}">
        <label style="margin-top:8px">Why? (optional)</label>
        <input type="text" name="askReason" maxlength="300" placeholder="Took way longer than expected">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn money">I’m finished! ✔</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    if (form.askMore.checked) {
      const amt = Number(form.askAmount.value);
      body.requestMore = {
        amount: chore.reward_type === 'money' ? Math.round(amt * 100) : Math.round(amt),
        reason: form.askReason.value,
      };
    }
    closeModal();
    act(api(`/api/chores/${chore.id}/done`, { method: 'POST', body }), 'Nice work! A parent will check it ✔');
  });

  root.querySelector('[name=askMore]').addEventListener('change', (e) => {
    $('.ask-more', root).hidden = !e.target.checked;
  });
}

function approveModal(chore) {
  const r = reward(chore);
  const hasAsk = chore.requested_reward_amount != null;
  const defaultAmt = hasAsk ? chore.requested_reward_amount : chore.reward_amount;
  const displayAmt = chore.reward_type === 'money' ? (defaultAmt / 100) : defaultAmt;
  openModal(`
    <h2>✅ Approve “${esc(chore.title)}”</h2>
    <form>
      ${hasAsk ? rewardAskHtml(chore) : ''}
      <div class="field"><label>Pay (${chore.reward_type === 'money' ? CUR() : 'points'}) — posted as ${r.amount}</label>
        <input type="number" name="amount" required min="0.01" step="any" value="${displayAmt}"></div>
      <div class="field"><label>Note (optional)</label>
        <input type="text" name="note" maxlength="500" placeholder="Nice work!"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn money">Approve &amp; pay</button>
      </div>
    </form>`, (form) => {
    const raw = Number(form.amount.value);
    const body = {
      amount: chore.reward_type === 'money' ? Math.round(raw * 100) : Math.round(raw),
      note: form.note.value,
    };
    closeModal();
    act(api(`/api/chores/${chore.id}/approve`, { method: 'POST', body }), 'Approved — reward paid! 🎉');
  });
}

function redemptionDecisionModal(r, decision) {
  const isApprove = decision === 'approve';
  openModal(`
    <h2>${isApprove ? '🎁 Grant' : '🚫 Decline'} ${esc(r.member_name)}’s request</h2>
    <div style="margin-bottom:12px;font-weight:700">${esc(r.wish || 'Reward')} — ★${r.points}</div>
    <form>
      <div class="field"><label>Note (optional)</label>
        <input type="text" name="note" maxlength="300" placeholder="${isApprove ? 'Enjoy!' : 'Maybe next time'}"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn ${isApprove ? 'money' : 'danger'}">${isApprove ? 'Grant' : 'Decline'}</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    closeModal();
    act(api(`/api/redemptions/${r.id}/${decision}`, { method: 'POST', body }), isApprove ? 'Granted! 🎁' : 'Declined');
  });
}

function habitDecisionModal(h, decision) {
  const isForgive = decision === 'forgive';
  const missed = h.missed_days ?? h.missedDays ?? 0;
  openModal(`
    <h2>${isForgive ? '💛 Forgive' : '🔁 Start over'} “${esc(h.title)}”</h2>
    <div style="margin-bottom:12px;font-weight:700">${esc(h.member_name)} missed ${missed} day${missed === 1 ? '' : 's'}</div>
    <form>
      <div class="field"><label>Note (optional)</label>
        <input type="text" name="note" maxlength="300" placeholder="${isForgive ? 'Just this once!' : 'Let’s try again tomorrow'}"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn ${isForgive ? 'money' : 'ghost'}">${isForgive ? 'Forgive' : 'Start over'}</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    closeModal();
    act(api(`/api/habits/${h.id}/${decision}`, { method: 'POST', body }),
      isForgive ? 'Forgiven — streak lives on 💛' : 'Streak restarts from day one');
  });
}

// "I did this on my own" — any member logs a task they already did and asks
// for a reward; it lands straight in the parent's review queue.
function selfReportModal() {
  let rewardType = 'points';
  const isMoney = () => rewardType === 'money';
  const pending = [];

  const root = openModal(`
    <h2>🙋 I did this on my own!</h2>
    <form>
      <div class="field"><label>What did you do?</label>
        <input type="text" name="title" required maxlength="120" placeholder="Cleaned my room"></div>
      <div class="field"><label>Tell us about it</label>
        <textarea name="description" maxlength="1000" placeholder="I organized my closet and vacuumed too!"></textarea></div>
      <div class="field"><label>What would you like for it?</label>
        <div class="seg">
          <button type="button" class="money" data-rt="money">💵 Cash</button>
          <button type="button" class="points on" data-rt="points">⭐ Points</button>
        </div></div>
      <div class="field"><label id="srAmtLabel">Points</label>
        <input type="number" name="amount" required min="0.01" step="any" value="10"></div>
      <div class="field"><label>Photos or a short video (optional, max ${MAX_ATTACHMENTS})</label>
        <input type="file" name="mediaFiles" accept="image/*,video/*" multiple>
        <div class="media-pending"></div></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn claim">Send to parents 🙋</button>
      </div>
    </form>`, async (form) => {
    const rawAmt = Number(form.amount.value);
    const body = {
      selfReported: true,
      title: form.title.value,
      description: form.description.value,
      rewardType,
      rewardAmount: isMoney() ? Math.round(rawAmt * 100) : Math.round(rawAmt),
    };
    const files = pending.slice();
    closeModal();
    if (files.length) toast('Uploading… ⏳');
    try {
      const resp = await api('/api/chores', { method: 'POST', body });
      for (const f of files) await uploadMedia(resp.chore.id, f, 'proof');
      toast('Sent! A parent will take a look 🙋');
    } catch (err) {
      toast(err.message);
    }
    await refresh().catch(() => {});
  });

  root.querySelectorAll('[data-rt]').forEach((b) => b.addEventListener('click', () => {
    rewardType = b.dataset.rt;
    root.querySelectorAll('[data-rt]').forEach((x) => x.classList.toggle('on', x === b));
    $('#srAmtLabel', root).textContent = isMoney() ? `Amount (${CUR()})` : 'Points';
  }));

  const fileInput = root.querySelector('input[name=mediaFiles]');
  const chipBox = $('.media-pending', root);
  function renderChips() {
    chipBox.innerHTML = pending.map((f, i) => `<span class="media-chip">
        ${f.type.startsWith('image/') ? `<img src="${URL.createObjectURL(f)}" alt="">` : '🎬'}
        <button type="button" data-rm-pending="${i}" title="Remove">✕</button></span>`).join('');
    chipBox.querySelectorAll('[data-rm-pending]').forEach((b) => b.addEventListener('click', () => {
      pending.splice(Number(b.dataset.rmPending), 1);
      renderChips();
    }));
  }
  fileInput.addEventListener('change', () => {
    for (const f of Array.from(fileInput.files)) {
      if (pending.length >= MAX_ATTACHMENTS) { toast(`Max ${MAX_ATTACHMENTS} attachments`); break; }
      if (f.type.startsWith('video/') && f.size > MAX_VIDEO_MB * 1024 * 1024) { toast(`Video too big (max ${MAX_VIDEO_MB} MB)`); continue; }
      if (!f.type.startsWith('image/') && !f.type.startsWith('video/')) continue;
      pending.push(f);
    }
    fileInput.value = '';
    renderChips();
  });
}

function sendbackModal(id) {
  openModal(`
    <h2>↩️ Send back</h2>
    <form>
      <div class="field"><label>What still needs doing?</label>
        <input type="text" name="note" maxlength="300" placeholder="Missed the corners!" autofocus></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn danger">Send back</button>
      </div>
    </form>`, (form) => {
    const body = { note: form.note.value };
    closeModal();
    act(api(`/api/chores/${id}/sendback`, { method: 'POST', body }), 'Sent back for another pass');
  });
}

function payoutModal(memberId) {
  const m = S.members.find((x) => x.id === memberId);
  openModal(`
    <h2>💸 Pay ${esc(m.name)}</h2>
    <form>
      <div class="field"><label>Amount (${CUR()}) — owed ${money(m.moneyCents)}</label>
        <input type="number" name="amount" required min="0.01" max="${m.moneyCents / 100}" step="any" value="${m.moneyCents / 100}"></div>
      <div class="field"><label>Note</label>
        <input type="text" name="note" maxlength="200" placeholder="Cash payout" value="Cash payout"></div>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn money">Record payment</button>
      </div>
    </form>`, (form) => {
    const amountCents = Math.round(Number(form.amount.value) * 100);
    const body = { memberId, amountCents, note: form.note.value };
    closeModal();
    // Split payouts are fine — balances always derive live from the ledger,
    // so the remainder below is exactly what's still owed after this one.
    const remaining = m.moneyCents - amountCents;
    act(api('/api/payouts', { method: 'POST', body }),
      remaining > 0 ? `Paid ${money(amountCents)} — ${money(remaining)} still owed 💸` : 'Paid in full 💸');
  });
}

// Parent-only: expand a roster row to show that member's cash ledger
// history in place, so split payouts across multiple days stay auditable.
async function toggleRosterHistory(memberId, btn) {
  const box = document.getElementById(`rh-${memberId}`);
  if (!box) return;
  if (!box.hidden) { box.hidden = true; btn.textContent = 'History'; return; }
  btn.textContent = 'Hide history';
  box.hidden = false;
  box.innerHTML = '<div class="row-card">Loading…</div>';
  try {
    const { entries } = await api(`/api/ledger?memberId=${memberId}`);
    const moneyEntries = entries.filter((e) => e.kind === 'money');
    box.innerHTML = moneyEntries.length
      ? moneyEntries.map((e) => `<div class="row-card"><span class="em">${e.amount >= 0 ? '🪙' : '💸'}</span>
          <div class="grow"><div class="t">${esc(e.note || e.chore_title || 'Entry')}</div>
          <div class="s">${ago(e.created_at)}</div></div>
          <span class="amt ${e.amount < 0 ? 'neg' : 'pos'}">${e.amount > 0 ? '+' : '−'}${money(Math.abs(e.amount))}</span></div>`).join('')
      : '<div class="row-card">No cash history yet</div>';
  } catch (err) {
    box.innerHTML = `<div class="row-card">${esc(err.message)}</div>`;
  }
}

function profileModal() {
  const m = S.me.member;
  let avatar = m.avatar;
  const root = openModal(`
    <h2>👤 My profile</h2>
    <form>
      <div class="field"><label>Name</label>
        <input type="text" name="name" required maxlength="60" value="${esc(m.name)}"></div>
      <div class="field"><label>Avatar</label>
        <div class="emoji-grid">${EMOJIS.map((e) => `<button type="button" data-em="${e}" class="${e === avatar ? 'on' : ''}">${e}</button>`).join('')}</div></div>
      <div class="field"><label>Signed in as</label>
        <input type="text" disabled value="${esc(m.email || (isDevice() ? 'Paired device' : 'No sign-in'))} · ${m.role}"></div>
      ${isParent() && ownSignIn() ? `
        <button type="button" class="btn ghost wide" data-action="kid-mode">🧒 Kid mode</button>
        <button type="button" class="btn ghost wide" data-action="parent-pin">🔒 ${m.has_pin ? 'Change' : 'Set'} parent PIN</button>` : ''}
      ${ownSignIn() ? `
        ${S.me.operator ? '<a class="btn ghost wide" href="/operator">🛠 Operator page</a>' : ''}
        <button type="button" class="btn ghost wide" data-action="methods">🔑 Sign-in methods</button>
        <button type="button" class="btn ghost wide" data-action="sign-out">🚪 Sign out</button>
        ${S.me.household.isOwner ? '' : '<button type="button" class="btn ghost wide" data-action="delete-account">🗑 Delete my account</button>'}` : ''}
      ${S.me.household.isOwner ? '<button type="button" class="btn ghost wide" data-action="household">⚙️ Household settings</button>' : ''}
      <button type="button" class="btn ghost reload" data-reload>🔄 Refresh app</button>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Save</button>
      </div>
    </form>`, (form) => {
    closeModal();
    act(api('/api/me', { method: 'PATCH', body: { name: form.name.value, avatar } }), 'Profile saved');
  });

  root.querySelectorAll('[data-em]').forEach((b) => b.addEventListener('click', () => {
    avatar = b.dataset.em;
    root.querySelectorAll('[data-em]').forEach((x) => x.classList.toggle('on', x === b));
  }));

  $('[data-reload]', root).addEventListener('click', reloadApp);
}

// Owner only: currency symbol and time zone for the whole household. The zone
// starts at the saved one, or this browser's if none has been chosen.
function householdModal() {
  const h = S.me.household;
  const zone = h.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const known = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [];
  const zones = [...new Set([zone, 'UTC', ...known])].sort();
  openModal(`
    <h2>⚙️ Household settings</h2>
    <form>
      <div class="field"><label>Currency symbol</label>
        <input type="text" name="currency" required maxlength="5" value="${esc(h.currency)}"></div>
      <div class="field"><label>Time zone</label>
        <select name="timeZone">${zones.map((z) => `<option${z === zone ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></div>
      <label class="check-row"><input type="checkbox" name="shareLinks"${h.shareLinks ? ' checked' : ''}>
        <span>Allow public share links for open jobs
          <span class="hint">Anyone with a link sees that job’s title, description, reward and first photo, without signing in. Proof photos are never shown. Turning this off stops every link; turning it on again revives them.</span></span></label>
      ${backupButtonsHtml()}
      <button type="button" class="btn ghost wide" data-action="transfer">🔑 Transfer ownership</button>
      <button type="button" class="btn danger wide" data-action="delete-household">🗑 Delete household</button>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn">Save</button>
      </div>
    </form>`, (form) => {
    const body = { currency: form.currency.value, timeZone: form.timeZone.value, shareLinks: form.shareLinks.checked };
    closeModal();
    act(api('/api/household', { method: 'PATCH', body }), 'Household settings saved');
  });
}

// Wipe every local cache + service worker, then reload a completely fresh copy.
async function reloadApp() {
  toast('Refreshing…');
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch { /* best effort — reload proceeds regardless */ }
  location.reload();
}

// ─── Actions (event delegation) ──────────────────────────────────────────────

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const id = Number(el.dataset.id);
  const chore = S.chores.find((c) => c.id === id);

  switch (el.dataset.action) {
    case 'household': return householdModal();
    case 'invite':     return inviteModal();
    case 'reset-link': return createResetLink(S.members.find((m) => m.id === id));
    case 'sign-out':   return signOut();
    case 'remove-member': return removeMemberModal(S.members.find((m) => m.id === id));
    case 'delete-account': return deleteAccountModal();
    case 'transfer':      return transferModal();
    case 'export-done':   return exportDone();
    case 'export-later':  return exportLater();
    case 'import-backup': return importModal();
    case 'delete-household': return deleteHouseholdModal();
    case 'kid-mode':   return kidModeModal();
    case 'kid-back':   return leaveKidMode();
    case 'parent-pin': return setPinModal({ mine: true });
    case 'access':     return accessModal(S.members.find((m) => m.id === id));
    case 'add-kid':    return addKidModal();
    case 'device-rm':
      if (confirm('Remove this device? It is signed out straight away.')) {
        act(api(`/api/devices/${encodeURIComponent(el.dataset.device)}`, { method: 'DELETE' }), 'Device removed');
      }
      return;
    case 'methods':    return methodsModal();
    case 'starter-jobs': return act(api('/api/household/starter-jobs', { method: 'POST' }), 'Starter jobs added');
    case 'media': {
      const url = mediaUrl(el.dataset.chore, el.dataset.id);
      openModal(el.dataset.kind === 'image'
        ? `<img class="lightbox" src="${url}" alt="">`
        : `<video class="lightbox" src="${url}" controls autoplay playsinline></video>`);
      return;
    }
    case 'claim':    return claimModal(chore);
    case 'unclaim':  return unclaimModal(chore);
    case 'done':     return doneModal(chore);
    case 'approve':  return approveModal(chore);
    case 'sendback': return sendbackModal(id);
    case 'extend':   return extendModal(id);
    case 'proof-photo': return addProof(id, 'photo');
    case 'proof-video': return addProof(id, 'video');
    case 'proof-pick':  return addProof(id, 'pick');
    case 'proof-rm':
      return act(api(`/api/chores/${el.dataset.chore}/media/${el.dataset.id}`, { method: 'DELETE' }), 'Proof removed');
    case 'step':
      return act(api(`/api/chores/${id}/checklist/${el.dataset.idx}`, { method: 'POST' }));
    case 'habit-new':     return habitModal(null);
    case 'habit-edit':    return habitModal(S.habits.find((h) => h.id === id));
    case 'habit-checkin': return checkinHabit(id);
    case 'habit-ask':     return act(api(`/api/habits/${id}/forgiveness`, { method: 'POST' }), 'Asked! A parent will decide 🙏');
    case 'habit-forgive': return habitDecisionModal(S.habits.find((h) => h.id === id), 'forgive');
    case 'habit-deny':    return habitDecisionModal(S.habits.find((h) => h.id === id), 'deny');
    case 'habit-delete':
      if (confirm('Delete this streak?')) act(api(`/api/habits/${id}`, { method: 'DELETE' }), 'Streak deleted');
      return;
    case 'share':    return shareChore(chore);
    case 'repost':   return act(api(`/api/chores/${id}/repost`, { method: 'POST' }), 'Posted again 📌');
    case 'edit':     return choreModal(chore);
    case 'delete':
      if (confirm('Delete this job?')) act(api(`/api/chores/${id}`, { method: 'DELETE' }), 'Deleted');
      return;
    case 'redeem':      return redeemModal();
    case 'payout':      return payoutModal(id);
    case 'red-approve': return redemptionDecisionModal(S.redemptions.find((r) => r.id === id), 'approve');
    case 'red-decline': return redemptionDecisionModal(S.redemptions.find((r) => r.id === id), 'decline');
    case 'toggle-role':
      return act(api(`/api/members/${id}/role`, {
        method: 'PATCH',
        body: { role: el.dataset.role === 'parent' ? 'kid' : 'parent' },
      }), 'Role updated');
    case 'roster-history': return toggleRosterHistory(id, el);
  }
});

// Share a job posting: mint the chore's capability token, then share the
// public /share/<token> page — it carries the Open Graph preview (title +
// reward + description + photo) that WhatsApp & co. render. Tokens are
// unguessable, so only jobs someone actually shared are reachable publicly.
// Native share sheet on mobile, clipboard fallback on desktop.
async function shareChore(chore) {
  let token;
  try {
    ({ token } = await api(`/api/chores/${chore.id}/share`, { method: 'POST' }));
  } catch (err) {
    return toast(err.message);
  }
  const url = `${location.origin}/share/${token}`;
  const r = reward(chore);
  const copy = () => navigator.clipboard.writeText(url)
    .then(() => toast('Link copied! 📋'), () => toast(url));
  if (navigator.share) {
    navigator.share({ title: chore.title, text: `${chore.title} — earn ${r.amount}!`, url })
      .catch((err) => { if (err.name !== 'AbortError') copy(); });
  } else {
    copy();
  }
}

// Tabs (hash-backed so the active tab survives reload / PWA relaunch)
function showView(name) {
  if (!document.getElementById(`view-${name}`)) name = 'board'; // the hash may be a link token
  document.querySelectorAll('.dock button').forEach((x) => x.classList.toggle('active', x.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
}

document.querySelectorAll('.dock button').forEach((b) => b.addEventListener('click', () => {
  history.replaceState(null, '', `#${b.dataset.view}`);
  showView(b.dataset.view);
}));

if (location.hash.length > 1) showView(location.hash.slice(1));

$('#fabPost').addEventListener('click', () => choreModal(null));
$('#fabSelfReport').addEventListener('click', () => selfReportModal());
$('#avatarChip').addEventListener('click', profileModal);

// Refresh when the app returns to the foreground (PWA-friendly).
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.me) refresh().catch(() => {});
});

// Keep countdown chips ticking while a timed job is on the board. Re-render
// only (no network) — and only when no modal is open, so typing isn't lost.
setInterval(() => {
  if (document.hidden || !S.me || $('#modalRoot').children.length) return;
  if (S.chores.some((c) => ['open', 'claimed'].includes(c.status) && (deadlineOf(c) || c.limit_hours))) {
    renderBoard();
  }
}, 30_000);

// ─── Service worker ──────────────────────────────────────────────────────────

if ('serviceWorker' in navigator) {
  // If a page loaded under an OLD service worker and a new one takes control
  // (skipWaiting + claim), reload once so HTML and JS can never be from two
  // different deploys. Skipped on first-ever install (no previous controller).
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register('/sw.js').catch((err) => {
    console.warn('SW registration failed:', err);
  });
}

// ─── Boot ────────────────────────────────────────────────────────────────────

boot();
