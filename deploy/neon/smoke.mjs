import fs from 'node:fs';
const U = (process.env.APP_URL || '').replace(/\/+$/, '');
if (!U || !process.env.SMOKE_PASSWORD) throw new Error('Set APP_URL and SMOKE_PASSWORD (use an empty trial install only)');
const password = process.env.SMOKE_PASSWORD;
function client() {
  let jar = {};
  return async (label, method, path, body, type) => {
    const headers = { origin: U, cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (type) headers['content-type'] = type; else if (body) { headers['content-type'] = 'application/json'; body = JSON.stringify(body); }
    const t = Date.now();
    const res = await fetch(U + path, { method, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar[k] = v; }
    const buf = Buffer.from(await res.arrayBuffer());
    const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(buf) : null;
    console.log(res.status, `${Date.now() - t}ms`, label, res.status >= 400 ? buf.toString().slice(0, 200) : '');
    return { res, json, buf };
  };
}
const parent = client(), kid = client(), anon = client(), other = client();
await anon('health', 'GET', '/api/health');
await anon('app page', 'GET', '/');
await anon('static js', 'GET', '/app.js');
const who = { email: 'parent@example.com', password, name: 'Test Parent', householdName: 'Trial Home' };
let r = await parent('sign up (first household)', 'POST', '/api/auth/signup', who);
if (r.res.status !== 201) await parent('sign in', 'POST', '/api/auth/login', who);
await other('second household refused (closed)', 'POST', '/api/auth/signup', { ...who, email: 'x@example.com' });
await anon('wrong password', 'POST', '/api/auth/login', { email: who.email, password: 'wrongwrongwrong' });
r = await parent('add kid without account', 'POST', '/api/members', { name: 'Test Kid', avatar: '🙂' });
const kidId = r.json?.member?.id;
r = await parent('pairing code', 'POST', `/api/members/${kidId}/pair`, {});
console.log('  pairing keys', Object.keys(r.json || {}));
const token = r.json?.token || r.json?.url?.split(/[#=/]/).pop();
await kid('kid device pairs', 'POST', '/api/auth/pair/accept', { token });
r = await parent('post job', 'POST', '/api/chores', { title: 'Sweep', rewardType: 'points', rewardAmount: 5, proofRequired: true });
const id = r.json?.chore?.id;
const png = fs.readFileSync(new URL('../../public/icons/icon-512.png', import.meta.url));
r = await parent('upload photo to Neon storage', 'POST', `/api/chores/${id}/media`, png, 'image/png');
const mid = r.json?.media?.id;
r = await parent('download photo', 'GET', `/api/chores/${id}/media/${mid}`);
console.log('  bytes match', r.buf.equals(png));
await anon('photo without sign-in', 'GET', `/api/chores/${id}/media/${mid}`);
await kid('kid claims', 'POST', `/api/chores/${id}/claim`, {});
await kid('kid uploads proof', 'POST', `/api/chores/${id}/proof`, png, 'image/png');
await kid('kid done', 'POST', `/api/chores/${id}/done`, {});
await kid('kid cannot approve', 'POST', `/api/chores/${id}/approve`, {});
await parent('parent approves', 'POST', `/api/chores/${id}/approve`, {});
await parent('turn on share links', 'PATCH', '/api/household', { shareLinks: true });
r = await parent('make share link', 'POST', `/api/chores/${id}/share`, {});
if (r.json?.token) { r = await anon('public share page', 'GET', `/share/${r.json.token}`); console.log('  og:image', r.buf.toString().includes('og:image')); }
const mp4 = (mb) => Buffer.alloc(mb * 1024 * 1024, 7);
r = await parent('post job 2', 'POST', '/api/chores', { title: 'Video test', rewardType: 'points', rewardAmount: 1 });
const id2 = r.json?.chore?.id;
for (const mb of [8, 15]) await parent(`upload ${mb} MB video`, 'POST', `/api/chores/${id2}/media`, mp4(mb), 'video/mp4').catch((e) => console.log('  failed', e.cause?.code || e.message));
r = await parent('repost copies media', 'POST', `/api/chores/${id}/repost`, {});
await parent('export household', 'GET', '/api/household/export');
