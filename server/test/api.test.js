import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const PASSWORD = 'test-dashboard-password';
const JOIN = 'test-join-code';
const HOUR = Math.floor(Date.now() / 3600000) - 2;
const iso = (h) => `${new Date(h * 3600000).toISOString().slice(0, 19)}Z`;
const RANGE = `from=${iso(HOUR - 24)}&to=${iso(HOUR + 2)}&tzo=0`;
let app;
let base;
let cookie = '';

before(async () => {
  app = createApp({
    ...loadConfig({}), dbPath: ':memory:', dashboardPassword: PASSWORD, joinCode: JOIN,
    sessionSecret: 's'.repeat(32), quiet: true,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

async function call(method, path, { body, token, auth = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (auth) {
    headers.Cookie = cookie;
    if (method !== 'GET') headers['X-Teamtally'] = '1';
  }
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text, headers: res.headers };
}

function seg(over = {}) {
  return {
    tool: 'claude_code', session_key: 'sess-1', segment: 'aa11', kind: 'main', project: 'shop-app',
    client: 'claude-desktop', client_version: '2.1.334', started_at: iso(HOUR), last_activity_at: iso(HOUR),
    account: { key: 'e:abc', hint: 'as•••@example.com' },
    usage: [{ model: 'claude-opus-5-5', hour: HOUR, input: 1000, cached: 800, cache_write: 100, output: 50, reasoning: 10, calls: 2 }],
    ...over,
  };
}

async function join(name, team) {
  const j = await call('POST', '/api/v1/join', { body: { code: JOIN, name, team } });
  assert.equal(j.status, 200, JSON.stringify(j.body));
  const code = /--code '([^']+)'/.exec(j.body.install_command)[1];
  const inst = await call('POST', '/api/v1/install', { body: { code, hostname: 'mac-1', os_user: 'dev', tracker_version: '1.0.0' } });
  assert.equal(inst.status, 200, JSON.stringify(inst.body));
  return {
    token: inst.body.token, code, person: inst.body.person, command: j.body.install_command,
    windows: j.body.install_command_windows,
  };
}

test('join form gives a one-time install code that becomes a device token', async () => {
  assert.equal((await call('POST', '/api/v1/join', { body: { code: 'wrong', name: 'X', team: 'Y' } })).status, 403);
  assert.equal((await call('POST', '/api/v1/join', { body: { code: JOIN, name: 'X', team: '' } })).status, 400);
  const { token, code, person, command, windows } = await join('Asha Rao', 'iOS');
  assert.match(token, /^tt_/);
  assert.deepEqual([person.name, person.team], ['Asha Rao', 'iOS']);
  assert.match(command, /^curl -fsSL 'http:\/\/127\.0\.0\.1:\d+\/tracker\.py'/);
  assert.match(windows, /^if \(Get-Command py .*Invoke-WebRequest .*py -3 \$f install --server 'http:\/\/127\.0\.0\.1:\d+' --code 'ic_/);
  assert.match(windows, /winget install -e --id Python\.Python\.3\.12/);
  assert.equal((await call('POST', '/api/v1/install', { body: { code } })).status, 401, 'install codes work once');
  assert.deepEqual((await call('POST', '/api/v1/join/teams', { body: { code: JOIN } })).body.teams, ['iOS']);
  const same = await join('asha rao', 'ios');  // same person and team, any capitalisation
  assert.deepEqual([same.person.name, same.person.team], ['Asha Rao', 'iOS']);
});

test('dashboard needs the password', async () => {
  assert.equal((await call('GET', '/api/v1/stats')).status, 401);
  assert.equal((await call('POST', '/api/v1/login', { body: { password: 'nope' } })).status, 401);
  const ok = await call('POST', '/api/v1/login', { body: { password: PASSWORD } });
  assert.equal(ok.status, 200);
  [cookie] = ok.headers.get('set-cookie').split(';');
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  assert.equal((await call('GET', '/api/v1/stats', { auth: true })).status, 200);
});

test('uploads are idempotent per segment and feed every breakdown', async () => {
  const { token } = await join('Ben Lee', 'Backend');
  const codex = seg({
    tool: 'codex', session_key: 'th-1', segment: 'bb22', client: 'Codex Desktop', account: { key: 'x:1', hint: 'ChatGPT account #1' },
    usage: [{ model: 'gpt-6.2-sol', hour: HOUR, input: 5000, cached: 4000, cache_write: 0, output: 300, reasoning: 100, calls: 3 }],
  });
  for (let i = 0; i < 2; i += 1) {  // the same upload twice must not double anything
    const r = await call('POST', '/api/v1/ingest', { token, body: { tracker_version: '1.0.0', hostname: 'mac-2', segments: [seg(), codex] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const s = (await call('GET', `/api/v1/stats?${RANGE}`, { auth: true })).body;
  assert.equal(s.totals.total, 1050 + 5300);
  assert.equal(s.totals.sessions, 2);
  assert.deepEqual(s.by_team.map((t) => [t.name, t.total]), [['Backend', 6350]]);
  assert.equal(s.by_person[0].codex, 5300);
  assert.equal(s.by_person[0].top_model, 'gpt-6.2-sol');
  assert.deepEqual(s.by_model.map((m) => m.model), ['gpt-6.2-sol', 'claude-opus-5-5']);
  assert.deepEqual(s.by_client.map((c) => c.client).sort(), ['Codex Desktop', 'claude-desktop']);

  const grown = seg({ usage: [{ model: 'claude-opus-5-5', hour: HOUR, input: 2000, cached: 0, cache_write: 0, output: 100, reasoning: 0, calls: 4 }] });
  await call('POST', '/api/v1/ingest', { token, body: { segments: [grown] } });
  const s2 = (await call('GET', `/api/v1/stats?${RANGE}&tool=claude_code`, { auth: true })).body;
  assert.equal(s2.totals.total, 2100, 'a re-sent segment replaces its old numbers');

  const sessions = (await call('GET', `/api/v1/sessions?${RANGE}&sort=total`, { auth: true })).body.sessions;
  assert.deepEqual(sessions.map((x) => x.total), [5300, 2100]);
});

test('assigning an account to a person moves its usage to them', async () => {
  const admin = (await call('GET', '/api/v1/admin', { auth: true })).body;
  const acct = admin.accounts.find((a) => a.hint === 'as•••@example.com');
  const asha = admin.people.find((p) => p.name === 'Asha Rao');
  const r = await call('PATCH', `/api/v1/admin/accounts/${acct.id}`, { auth: true, body: { person_id: asha.id, label: 'Asha work' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = (await call('GET', `/api/v1/stats?${RANGE}`, { auth: true })).body;
  const byName = Object.fromEntries(s.by_person.map((p) => [p.name, p.total]));
  assert.deepEqual(byName, { 'Ben Lee': 5300, 'Asha Rao': 2100 });
  assert.deepEqual(s.by_team.map((t) => t.name).sort(), ['Backend', 'iOS']);
  assert.ok(s.by_account.some((a) => a.label === 'Asha work'));
  const iosOnly = (await call('GET', `/api/v1/stats?${RANGE}&team=${s.by_team.find((t) => t.name === 'iOS').id}`, { auth: true })).body;
  assert.equal(iosOnly.totals.total, 2100);
});

test('a session-start ping shows as live; revoked devices are refused', async () => {
  const { token } = await join('Chen Wu', 'iOS');
  const p = await call('POST', '/api/v1/ping', { token, body: { tool: 'claude_code', session_key: 'live-1', project: 'web' } });
  assert.equal(p.status, 200);
  const live = (await call('GET', '/api/v1/live', { auth: true })).body;
  assert.ok(live.sessions.some((x) => x.person === 'Chen Wu' && x.project === 'web'));
  const dev = (await call('GET', '/api/v1/admin', { auth: true })).body.devices.find((d) => d.person === 'Chen Wu');
  assert.equal((await call('DELETE', `/api/v1/admin/devices/${dev.id}`, { auth: true })).status, 200);
  assert.equal((await call('POST', '/api/v1/ping', { token, body: { tool: 'claude_code', session_key: 'x' } })).status, 401);
});

test('bad input is rejected and admin changes need the X-Teamtally header', async () => {
  const { token } = await join('Dee Patel', 'Data');
  assert.equal((await call('POST', '/api/v1/ingest', { token, body: { segments: [seg({ tool: 'gemini' })] } })).status, 400);
  const negative = seg({ usage: [{ model: 'm', hour: HOUR, input: -5 }] });
  assert.equal((await call('POST', '/api/v1/ingest', { token, body: { segments: [negative] } })).status, 400);
  assert.equal((await call('POST', '/api/v1/ingest', { body: { segments: [] } })).status, 401);
  const res = await fetch(`${base}/api/v1/admin/teams`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X' }),
  });
  assert.equal(res.status, 403);
  const rename = await call('PATCH', '/api/v1/admin/people/1', { auth: true, body: { name: 'Ben Lee' } });
  assert.equal(rename.status, 409, 'two people cannot share a name');
});

test('Slack summary covers yesterday by team and person', async () => {
  const { token } = await join('Eve Moss', 'Data');
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const noonYesterday = Math.floor((midnight.getTime() - 12 * 3600000) / 3600000);
  const y = seg({ session_key: 'y-1', segment: 'cc33', account: null, started_at: iso(noonYesterday), last_activity_at: iso(noonYesterday),
    usage: [{ model: 'claude-sonnet-5', hour: noonYesterday, input: 1500000, cached: 0, cache_write: 0, output: 20000, reasoning: 0, calls: 9 }] });
  assert.equal((await call('POST', '/api/v1/ingest', { token, body: { segments: [y] } })).status, 200);
  const { text } = (await call('POST', '/api/v1/admin/slack/preview', { auth: true, body: {} })).body;
  assert.match(text, /Team total: \*1\.5M tokens\*/);
  assert.match(text, /\*By team\*\n• Data: 1\.5M \(1 person\)/);
  assert.match(text, /• Eve Moss \(Data\): 1\.5M, mostly claude-sonnet-5/);
});

test('sub-agents and auto-review are counted inside their main chat', async () => {
  const { token } = await join('Fay Kim', 'Design');
  const u = (model, input, cached, output) => [{ model, hour: HOUR, input, cached, cache_write: 0, output, reasoning: 0, calls: 1 }];
  const segs = [
    seg({ session_key: 'chat-1', segment: 'dd01', root_key: 'chat-1', account: null, usage: u('claude-opus-5-5', 100, 60, 10) }),
    seg({ session_key: 'chat-1/agent-a', segment: 'dd02', kind: 'subagent', parent_key: 'chat-1', account: null,
      usage: u('claude-haiku-5', 50, 0, 5) }),  // no root_key sent: worked out from the parent
    seg({ tool: 'codex', session_key: 'th-main', segment: 'dd03', root_key: 'th-main', account: null, usage: u('gpt-6.2-sol', 40, 30, 4) }),
    seg({ tool: 'codex', session_key: 'th-9', segment: 'dd04', kind: 'auto_review', root_key: 'th-main', account: null,
      usage: u('codex-auto-review', 20, 0, 1) }),
  ];
  assert.equal((await call('POST', '/api/v1/ingest', { token, body: { segments: segs } })).status, 200);
  await call('POST', '/api/v1/ping', { token, body: { tool: 'claude_code', session_key: 'chat-1' } });

  const fay = (await call('GET', `/api/v1/people?${RANGE}`, { auth: true })).body.people.find((p) => p.name === 'Fay Kim');
  assert.deepEqual([fay.chats, fay.runs, fay.live, fay.total], [2, 4, 1, 230]);
  assert.deepEqual([fay.input - fay.cached, fay.cached, fay.output], [120, 90, 20]);

  const d = (await call('GET', `/api/v1/people/${fay.id}?${RANGE}`, { auth: true })).body;
  const claude = d.chats.find((c) => c.root === 'chat-1');
  const codex = d.chats.find((c) => c.root === 'th-main');
  assert.deepEqual([claude.total, claude.main_total, claude.subagents, claude.subagent_total], [165, 110, 1, 55]);
  assert.deepEqual([codex.total, codex.reviews, codex.review_total], [65, 1, 21]);
  assert.equal(d.summary.chats, 2);
  assert.deepEqual(d.live.map((c) => c.root), ['chat-1']);
  assert.equal(d.live[0].total, 165);
});

test('an empty upload clears a chat sent before but never creates one', async () => {
  const { token } = await join('Kim Ng', 'QA');
  const count = (sql, params = {}) => app.store.get(sql, params).n;
  const rows = (key) => count(`SELECT COUNT(*) AS n FROM usage_hourly u JOIN sessions s ON s.id = u.session_id
    WHERE s.session_key = $k`, { k: key });
  // A tracker with a count-from time re-sends old chats as empty updates; unknown ones leave no trace.
  const ghost = seg({ session_key: 'ghost-1', segment: 'ee01', account: { key: 'x:ghost', hint: 'ChatGPT account #ghost' }, usage: [] });
  assert.equal((await call('POST', '/api/v1/ingest', { token, body: { segments: [ghost] } })).status, 200);
  assert.equal(count('SELECT COUNT(*) AS n FROM sessions WHERE session_key = $k', { k: 'ghost-1' }), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM accounts WHERE account_key = 'x:ghost'"), 0);

  const kept = seg({ session_key: 'kim-1', segment: 'dd01' });
  await call('POST', '/api/v1/ingest', { token, body: { segments: [kept] } });
  assert.equal(rows('kim-1'), 1);
  await call('POST', '/api/v1/ingest', { token, body: { segments: [{ ...kept, usage: [] }] } });
  assert.equal(rows('kim-1'), 0, 'a chat that was sent before is cleared');
});

test('heartbeats show whether a computer is still reporting', async () => {
  const { token } = await join('Gus Ray', 'Design');
  const device = async () => (await call('GET', '/api/v1/admin', { auth: true })).body.devices.find((x) => x.person === 'Gus Ray');
  assert.equal((await device()).status.code, 'unknown');  // installed, no heartbeat yet
  await call('POST', '/api/v1/heartbeat', { token, body: { trigger: 'hook', hooks: true, background: true, result: 'ok' } });
  assert.equal((await device()).status.label, 'Background job stopped');  // only Claude Code hooks are reporting
  await call('POST', '/api/v1/heartbeat', { token, body: { trigger: 'schedule', hooks: false, background: true, tracker_version: '1.1.0' } });
  const d = await device();
  assert.deepEqual([d.status.code, d.status.flags, d.tracker_version], ['ok', ['Claude Code hooks removed'], '1.1.0']);
  const gus = (await call('GET', `/api/v1/people?${RANGE}`, { auth: true })).body.people.find((p) => p.name === 'Gus Ray');
  assert.equal(gus.status.label, 'Reporting');
});

test('token types: cached input, fresh input and output add up', async () => {
  const s = (await call('GET', `/api/v1/stats?${RANGE}&split=token`, { auth: true })).body;
  assert.equal(s.totals.fresh, s.totals.input - s.totals.cached);
  const sum = (k) => s.series.filter((r) => r.k === k).reduce((a, r) => a + r.total, 0);
  assert.deepEqual([sum('cached'), sum('fresh'), sum('output')], [s.totals.cached, s.totals.fresh, s.totals.output]);
  assert.ok(s.trend.length >= 1);
  assert.ok(s.totals.chats >= 1 && s.totals.chats <= s.totals.sessions);
});

test('pages, tracker download and security headers', async () => {
  for (const path of ['/', '/join', '/app.js', '/charts.js', '/join.js', '/styles.css', '/favicon.svg']) {
    const r = await call('GET', path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  }
  const py = await call('GET', '/tracker.py');
  assert.equal(py.status, 200);
  assert.match(py.body, /^#!\/usr\/bin\/env python3/);
  assert.equal((await call('GET', '/../src/app.js')).status, 404);
});
