import {
  h, compact, full, percent, countUp, stackedColumns, columns, barList, segmented, thinSplit, legend, table,
  hideTip, sparkline, statusPill, avatar, liveBadge,
} from './charts.js';

const TOOL = { claude_code: 'Claude Code', codex: 'Codex' };
const TOOL_CLS = { claude_code: 'k1', codex: 'k2' };
const KIND = { main: 'Main chat', subagent: 'Sub-agent', auto_review: 'Auto-review' };
const KIND_CLS = { main: 'k1', subagent: 'k2', auto_review: 'k3' };
const TOKEN = { cached: 'Cached input', fresh: 'Fresh input', output: 'Output' };
const TOKEN_CLS = { cached: 'k3', fresh: 'k1', output: 'k2' };
const CLIENT = {
  'claude-desktop': 'Claude desktop app', cli: 'Claude Code CLI', 'claude-vscode': 'Claude Code in VS Code',
  'claude-jetbrains': 'Claude Code in JetBrains', 'sdk-ts': 'Claude Agent SDK', 'sdk-py': 'Claude Agent SDK (Python)',
  'Codex Desktop': 'Codex desktop app', codex_cli_rs: 'Codex CLI', codex_vscode: 'Codex in VS Code',
  codex_exec: 'Codex (scripted)', unknown: 'Unknown app',
};
const RANGES = [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days']];
const RANGE_DAYS = { today: 1, '7d': 7, '30d': 30, '90d': 90 };
const SPLITS = [['tool', 'Tool'], ['token', 'Token type'], ['model', 'Model'], ['team', 'Team'], ['person', 'Person'],
  ['kind', 'Session type'], ['account', 'Account'], ['project', 'Project']];
const TABS = [['overview', 'Overview'], ['people', 'People'], ['setup', 'Team setup']];

const prefs = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`teamtally:${k}`);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try { localStorage.setItem(`teamtally:${k}`, JSON.stringify(v)); } catch { /* storage unavailable */ }
  },
};

const state = {
  tab: 'overview',
  personId: null,
  range: prefs.get('range', '7d'),
  split: prefs.get('split', 'tool'),
  tableView: false,
  f: { team: '', person: '', tool: '', model: '', kind: '', account: '' },
  options: null,
  stats: null,
  live: null,
  people: null,
  person: null,
  admin: null,
  search: '',
  liveCount: null,
  loadedAt: 0,
  authed: false,
};
if (!RANGE_DAYS[state.range]) state.range = '7d';
if (!SPLITS.some(([k]) => k === state.split)) state.split = 'tool';

const $ = (id) => document.getElementById(id);
const plural = (n, one, many) => (n === 1 ? one : many);

// ---------------------------------------------------------------- routing (#overview, #people, #people/12, #setup)

function readHash() {
  const m = /^#(overview|people|setup)(?:\/(\d+))?$/.exec(window.location.hash);
  if (!m) return false;
  [, state.tab] = m;
  state.personId = m[2] ? Number(m[2]) : null;
  return true;
}
if (!readHash()) {
  const saved = prefs.get('tab', 'overview');
  state.tab = saved === 'live' ? 'people' : TABS.some(([k]) => k === saved) ? saved : 'overview';
}

function go(tab, personId = null) {
  const hash = `#${tab}${personId ? `/${personId}` : ''}`;
  if (window.location.hash === hash) onRoute();
  else window.location.hash = hash;
}

function onRoute() {
  prefs.set('tab', state.tab);
  renderHeader();
  window.scrollTo(0, 0);
  refresh();
}
window.addEventListener('hashchange', () => {
  if (state.authed && readHash()) onRoute();
});

// ---------------------------------------------------------------- server calls

async function api(path, { method = 'GET', body } = {}) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    opts.headers = { 'Content-Type': 'application/json', 'X-Teamtally': '1' };
    opts.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/v1/login') {
    showLogin('Your session ended. Please sign in again.');
    throw new Error('signed out');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function rangeParams() {
  const now = new Date();
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  const days = RANGE_DAYS[state.range];
  from.setDate(from.getDate() - (days - 1));
  const tzo = -now.getTimezoneOffset();
  const p = new URLSearchParams({
    from: from.toISOString(), to: now.toISOString(), tzo: String(tzo), bucket: days <= 2 ? 'hour' : 'day', split: state.split,
  });
  for (const [k, v] of Object.entries(state.f)) if (v) p.set(k, v);
  return { p, from, now, days, tzo };
}

// ---------------------------------------------------------------- small UI pieces

let toastTimer = null;
function toast(message, isError = false) {
  const t = $('toast');
  t.textContent = message;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}

function copyText(text, done = 'Copied') {
  const fallback = () => {
    const ta = h('textarea', { class: 'offscreen', 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); toast(done); } catch { toast('Select the text and copy it by hand.', true); }
    ta.remove();
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => toast(done), fallback);
  else fallback();
}

function ago(iso) {
  if (!iso) return '–';
  const sec = (Date.now() - Date.parse(iso)) / 1000;
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
  if (sec < 7 * 86400) return `${Math.floor(sec / 86400)} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function card(title, subtitle, { actions = [] } = {}) {
  const body = h('div', { class: 'card-body' });
  const el = h('section', { class: 'card', 'aria-label': title },
    h('div', { class: 'card-head' },
      h('div', { class: 'card-title' }, h('h2', { text: title }), subtitle ? h('p', { class: 'muted small', text: subtitle }) : null),
      actions.length ? h('div', { class: 'card-actions' }, actions) : null),
    body);
  return { el, body };
}

function breakdown(title, r) {
  const fresh = (r.input || 0) - (r.cached || 0);
  return {
    title,
    rows: [
      { cls: TOKEN_CLS.cached, value: compact(r.cached), label: 'cached input' },
      { cls: TOKEN_CLS.fresh, value: compact(fresh), label: 'fresh input' },
      { cls: TOKEN_CLS.output, value: compact(r.output), label: r.reasoning ? `output, incl. ${compact(r.reasoning)} reasoning` : 'output' },
    ],
    foot: `${full(r.total)} tokens${r.sessions !== undefined ? ` · ${full(r.sessions)} ${plural(r.sessions, 'session', 'sessions')}` : ''}`,
  };
}

function who(name, sub) {
  return h('div', {}, h('div', { class: 'cell-main', text: name }), sub ? h('div', { class: 'cell-sub', text: sub }) : null);
}

function tokenParts(r) {
  return [
    { key: 'cached', label: TOKEN.cached, cls: TOKEN_CLS.cached, value: r.cached || 0 },
    { key: 'fresh', label: TOKEN.fresh, cls: TOKEN_CLS.fresh, value: (r.input || 0) - (r.cached || 0) },
    { key: 'output', label: TOKEN.output, cls: TOKEN_CLS.output, value: r.output || 0 },
  ];
}

// Each entity keeps its color while it stays on screen; filters never repaint survivors.
const colorMaps = prefs.get('colors', {});
function assignColors(dim, keysByTotal) {
  const fixed = { tool: TOOL_CLS, kind: KIND_CLS, token: TOKEN_CLS }[dim];
  if (fixed) return { named: keysByTotal, other: [], cls: (k) => fixed[k] || 'ko' };
  const named = keysByTotal.slice(0, keysByTotal.length > 8 ? 7 : 8);
  const other = keysByTotal.slice(named.length);
  const map = colorMaps[dim] || (colorMaps[dim] = {});
  const taken = new Set();
  const slot = {};
  for (const k of named) {
    if (map[k] && !taken.has(map[k])) {
      slot[k] = map[k];
      taken.add(map[k]);
    }
  }
  const remembered = new Set(Object.values(map));
  for (const k of named) {
    if (slot[k]) continue;
    const free = [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => !taken.has(n));
    const pick = free.find((n) => !remembered.has(n)) ?? free[0];
    slot[k] = pick;
    map[k] = pick;
    taken.add(pick);
  }
  prefs.set('colors', colorMaps);
  return { named, other, cls: (k) => `k${slot[k]}` };
}

function seriesLabel(dim, k) {
  return ({ tool: TOOL, kind: KIND, token: TOKEN }[dim] || {})[k] || k;
}

// ---------------------------------------------------------------- sign in / out

function showLogin(message = '') {
  state.authed = false;
  hideTip();
  $('app').hidden = true;
  const root = $('login');
  root.hidden = false;
  const pw = h('input', { class: 'input', type: 'password', id: 'pw', autocomplete: 'current-password', required: true });
  const err = h('p', { class: 'error', role: 'alert', text: message });
  const btn = h('button', { class: 'btn primary block', type: 'submit', text: 'Sign in' });
  const form = h('form', { class: 'login-card' },
    h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 26, height: 26 }), h('span', { text: 'Teamtally' })),
    h('p', { class: 'muted', text: 'Claude Code and Codex usage for your whole team.' }),
    h('label', { class: 'field-label', for: 'pw', text: 'Dashboard password' }), pw, btn, err);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    try {
      await api('/api/v1/login', { method: 'POST', body: { password: pw.value } });
      showApp();
    } catch (x) {
      err.textContent = x.message === 'wrong password' ? 'That password is not right.' : x.message;
      btn.disabled = false;
    }
  });
  root.replaceChildren(form);
  pw.focus();
}

async function signOut() {
  await api('/api/v1/logout', { method: 'POST' }).catch(() => {});
  showLogin();
}

function applyTheme(mode) {
  if (mode === 'light' || mode === 'dark') document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
}

function themeButton() {
  const modes = ['auto', 'light', 'dark'];
  const names = { auto: 'Theme: auto', light: 'Theme: light', dark: 'Theme: dark' };
  const btn = h('button', { class: 'btn ghost', text: names[prefs.get('theme', 'auto')] || names.auto });
  btn.addEventListener('click', () => {
    const next = modes[(modes.indexOf(prefs.get('theme', 'auto')) + 1) % modes.length];
    prefs.set('theme', next);
    applyTheme(next);
    btn.textContent = names[next];
    renderView(false);
  });
  return btn;
}

// ---------------------------------------------------------------- shell

function showApp() {
  state.authed = true;
  $('login').hidden = true;
  $('app').hidden = false;
  renderHeader();
  refresh({ withOptions: true });
}

function renderHeader() {
  $('header').replaceChildren(
    h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 26, height: 26 }), h('span', { text: 'Teamtally' })),
    h('nav', { class: 'tabs', 'aria-label': 'Sections' }, TABS.map(([k, label]) => h('button', {
      class: `tab${state.tab === k ? ' on' : ''}`, 'aria-current': state.tab === k ? 'page' : null,
      onclick: () => go(k), text: label,
    }))),
    h('div', { class: 'top-right' }, h('span', { id: 'live-slot' }), h('span', { id: 'updated', class: 'muted small', 'aria-live': 'polite' }),
      themeButton(), h('button', { class: 'btn ghost', onclick: signOut, text: 'Sign out' })),
  );
  $('filters').hidden = state.tab === 'setup';
  paintLive();
}

function paintLive() {
  const slot = $('live-slot');
  if (slot) slot.replaceChildren(...[liveBadge(state.liveCount, () => go('people'))].filter(Boolean));
}

function anyFilter() {
  return Object.values(state.f).some(Boolean);
}

function setFilter(key, value) {
  state.f[key] = value === null || value === undefined ? '' : String(value);
  renderFilters();
  refresh();
}

function renderFilters() {
  const o = state.options || { teams: [], people: [], models: [], accounts: [] };
  const select = (key, all, options) => {
    const el = h('select', { class: 'select', 'aria-label': all },
      h('option', { value: '', text: all }), options.map(([v, t]) => h('option', { value: String(v), text: t })));
    el.value = state.f[key];
    if (el.value !== state.f[key]) state.f[key] = '';
    el.classList.toggle('active', Boolean(state.f[key]));
    el.addEventListener('change', () => setFilter(key, el.value));
    return el;
  };
  $('filters').replaceChildren(...[
    h('div', { class: 'seg-control', role: 'group', 'aria-label': 'Date range' }, RANGES.map(([k, t]) => h('button', {
      class: state.range === k ? 'on' : null, 'aria-pressed': String(state.range === k), text: t,
      onclick: () => {
        state.range = k;
        prefs.set('range', k);
        renderFilters();
        refresh();
      },
    }))),
    select('team', 'All teams', [...o.teams.map((t) => [t.id, t.name]), ['none', 'No team']]),
    state.tab === 'people' ? null : select('person', 'All people', o.people.map((p) => [p.id, p.name])),
    select('tool', 'Both tools', [['claude_code', 'Claude Code'], ['codex', 'Codex']]),
    select('model', 'All models', o.models.map((m) => [m.model, `${m.model} · ${TOOL[m.tool] || m.tool}`])),
    select('kind', 'All session types', Object.entries(KIND)),
    select('account', 'All accounts', [...o.accounts.map((a) => [a.id, `${a.name} · ${TOOL[a.tool] || a.tool}`]), ['none', 'Unknown account']]),
    anyFilter() ? h('button', {
      class: 'btn ghost', text: 'Clear filters',
      onclick: () => {
        for (const k of Object.keys(state.f)) state.f[k] = '';
        renderFilters();
        refresh();
      },
    }) : null,
  ].filter(Boolean));
}

let ticket = 0;
async function refresh({ quiet = false, withOptions = !quiet } = {}) {
  const mine = ++ticket;
  const view = $('view');
  if (!quiet) view.classList.add('busy');
  try {
    if (withOptions || !state.options) state.options = await api('/api/v1/filters');
    const { p } = rangeParams();
    if (state.tab === 'overview') {
      const [stats, live] = await Promise.all([api(`/api/v1/stats?${p}`), api(`/api/v1/live?${p}`)]);
      if (mine !== ticket) return;
      state.stats = stats;
      state.live = live;
      state.liveCount = new Set(live.sessions.map((x) => `${x.tool}:${x.root_key}`)).size;
    } else if (state.tab === 'people' && state.personId) {
      p.set('limit', String(Math.min(100, Math.max(30, quiet ? state.person?.chats.length || 30 : 30))));
      const person = await api(`/api/v1/people/${state.personId}?${p}`);
      if (mine !== ticket) return;
      state.person = person;
    } else if (state.tab === 'people') {
      const people = await api(`/api/v1/people?${p}`);
      if (mine !== ticket) return;
      state.people = people;
      state.liveCount = people.people.reduce((a, x) => a + x.live, 0);
    } else {
      const admin = await api('/api/v1/admin');
      if (mine !== ticket) return;
      state.admin = admin;
    }
    state.loadedAt = Date.now();
    if (!quiet) renderFilters();
    renderView(!quiet);
    paintLive();
    stamp();
  } catch (e) {
    if (e.message !== 'signed out') toast(e.message, true);
  } finally {
    if (mine === ticket) view.classList.remove('busy');
  }
}

function stamp() {
  const el = $('updated');
  if (el && state.loadedAt) el.textContent = `Updated ${ago(new Date(state.loadedAt).toISOString())}`;
}

function renderView(animate = false) {
  hideTip();
  const view = $('view');
  view.classList.toggle('anim', animate);
  if (state.tab === 'overview' && state.stats) renderOverview(animate);
  else if (state.tab === 'people' && state.personId && state.person) renderPerson(animate);
  else if (state.tab === 'people' && state.people) renderPeople();
  else if (state.tab === 'setup' && state.admin) renderSetup();
}

// ---------------------------------------------------------------- tiles

function delta(cur, prev, period) {
  if (!prev) return cur ? h('div', { class: 'delta', text: `New vs ${period}` }) : null;
  const d = (cur - prev) / prev;
  return h('div', { class: 'delta' },
    h('span', { class: 'delta-arrow', 'aria-hidden': 'true', text: d >= 0 ? '▲' : '▼' }),
    ` ${d >= 0 ? '+' : '−'}${percent(Math.abs(d))} vs ${period}`);
}

function statTile(label, value, sub, { trend, cls, animate, delta: deltaEl, fmt = compact } = {}) {
  const v = h('div', { class: 'tile-value', title: full(value) });
  countUp(v, value, fmt, animate);
  return h('div', { class: 'tile' },
    h('div', { class: 'tile-label' }, cls ? h('span', { class: `swatch ${cls}` }) : null, label),
    v,
    deltaEl || null,
    sub ? h('div', { class: 'tile-sub', text: sub }) : null,
    trend ? sparkline(trend, cls, { width: 120, height: 28 }) : null);
}

function bucketKeys(s) {
  const { from, now, tzo } = rangeParams();
  const keys = [];
  if (s.bucket === 'hour') {
    for (let b = Math.floor(from.getTime() / 3600000); b <= Math.floor(now.getTime() / 3600000); b += 1) keys.push(b);
  } else {
    const day = (d) => Math.floor((d.getTime() + tzo * 60000) / 86400000);
    for (let b = day(from); b <= day(now); b += 1) keys.push(b);
  }
  return keys;
}

function emptyState() {
  return h('section', { class: 'card empty-card' },
    h('h2', { text: 'No usage yet' }),
    h('p', { class: 'muted', text: anyFilter() ? 'Nothing matches these filters in this date range. Try clearing filters or a longer range.'
      : 'Once teammates install the tracker, their Claude Code and Codex usage shows up here within a few minutes, including their past usage.' }),
    anyFilter() ? null : h('button', { class: 'btn primary', text: 'Invite teammates', onclick: () => go('setup') }));
}

// ---------------------------------------------------------------- overview

function renderOverview(animate) {
  const s = state.stats;
  const view = $('view');
  view.replaceChildren();
  if (!s.totals.total && !state.live?.sessions.length) {
    view.append(emptyState());
    return;
  }
  const { days } = rangeParams();
  const period = days === 1 ? 'yesterday' : `previous ${days} days`;
  const t = s.totals;
  const pv = s.previous;
  const keys = bucketKeys(s);
  const byBucket = new Map(s.trend.map((r) => [r.b, r]));
  const trend = (f) => keys.map((b) => (byBucket.has(b) ? f(byBucket.get(b)) : 0));

  const hero = h('div', { class: 'hero-value', title: `${full(t.total)} tokens` });
  countUp(hero, t.total, compact, animate);
  const liveN = state.liveCount || 0;
  const tiles = [
    h('div', { class: 'tile hero' },
      h('div', { class: 'tile-label', text: 'Total tokens' }),
      h('div', { class: 'hero-row' }, hero, sparkline(trend((r) => r.fresh + r.cached + r.output), 'k1', { width: 200, height: 56 })),
      delta(t.total, pv.total, period),
      h('div', { class: 'tile-sub', text: `${compact(t.input)} input + ${compact(t.output)} output` })),
    statTile('Cached input', t.cached, `${t.input ? percent(t.cached / t.input) : '0%'} of input, read from cache`,
      { trend: trend((r) => r.cached), cls: TOKEN_CLS.cached, animate, delta: delta(t.cached, pv.cached, period) }),
    statTile('Fresh input', t.fresh, 'not from cache', { trend: trend((r) => r.fresh), cls: TOKEN_CLS.fresh, animate, delta: delta(t.fresh, pv.fresh, period) }),
    statTile('Output', t.output, t.reasoning ? `incl. ${compact(t.reasoning)} reasoning` : 'written by the models',
      { trend: trend((r) => r.output), cls: TOKEN_CLS.output, animate, delta: delta(t.output, pv.output, period) }),
    statTile('Chats', t.chats, `${full(t.sessions - t.chats)} background runs inside`, { animate, fmt: full, delta: delta(t.chats, pv.chats, period) }),
    statTile('People', t.people, 'used Claude Code or Codex', { animate, fmt: full, delta: delta(t.people, pv.people, period) }),
    h('button', { class: 'tile clickable', type: 'button', onclick: () => go('people') },
      h('div', { class: 'tile-label' }, liveN ? h('span', { class: 'pulse', 'aria-hidden': 'true' }) : null, 'Live now'),
      h('div', { class: 'tile-value', text: full(liveN) }),
      h('div', { class: 'tile-sub', text: `chats active in the last ${state.live?.minutes ?? 15} min · see who` })),
  ];
  tiles.forEach((tile, i) => tile.style.setProperty('--i', String(i)));
  view.append(h('section', { class: 'kpis', 'aria-label': 'Totals' }, tiles));

  const mix = card('Where the tokens go', `${t.input ? percent(t.cached / t.input) : '0%'} of input was read from cache instead of being processed fresh`);
  view.append(mix.el);
  segmented(mix.body, tokenParts(t), { amounts: true });

  const split = h('select', { class: 'select', 'aria-label': 'Split chart by' }, SPLITS.map(([k, label]) => h('option', { value: k, text: `By ${label.toLowerCase()}` })));
  split.value = state.split;
  split.addEventListener('change', () => {
    state.split = split.value;
    prefs.set('split', state.split);
    refresh({ withOptions: false });
  });
  const tableBtn = h('button', { class: 'btn', 'aria-pressed': String(state.tableView), text: state.tableView ? 'Show chart' : 'Show table' });
  tableBtn.addEventListener('click', () => {
    state.tableView = !state.tableView;
    renderView(false);
  });
  const time = card('Tokens over time', `${state.split === 'token' ? 'Cached input, fresh input and output' : 'Input (incl. cached) plus output'}, per ${s.bucket === 'hour' ? 'hour' : 'day'}`, { actions: [split, tableBtn] });
  view.append(time.el);
  renderTimeChart(time.body, s, keys);

  const teams = card('By team', 'Select a team to filter everything to it');
  const kinds = card('Session types', 'Sub-agents and auto-review run in the background');
  const apps = card('Apps', 'Where the sessions ran');
  view.append(h('div', { class: 'grid-3' }, teams.el, kinds.el, apps.el));
  barList(teams.body, s.by_team.map((tm) => ({
    label: tm.name, sub: `${tm.people} ${plural(tm.people, 'person', 'people')} · ${full(tm.sessions)} sessions`,
    value: tm.total, tip: breakdown(tm.name, tm), onClick: () => setFilter('team', tm.id ?? 'none'),
  })));
  segmented(kinds.body, s.by_kind.map((k) => ({ key: k.kind, label: KIND[k.kind] || k.kind, cls: KIND_CLS[k.kind] || 'ko', value: k.total })));
  barList(apps.body, s.by_client.map((c) => ({
    label: CLIENT[c.client] || c.client, sub: TOOL[c.tool] || c.tool, value: c.total, tip: breakdown(CLIENT[c.client] || c.client, c),
  })));

  const people = card('People', 'Select someone to see their chats, live sessions and computers', {
    actions: [legend([{ key: 'c', label: 'Claude Code', cls: 'k1' }, { key: 'x', label: 'Codex', cls: 'k2' }])],
  });
  view.append(people.el);
  people.body.append(table([
    { label: 'Person', render: (p) => h('div', { class: 'who' }, avatar(p.name, 'sm'), who(p.name, p.team)) },
    { label: 'Tokens', num: true, render: (p) => compact(p.total), title: (p) => `${full(p.total)} tokens` },
    { label: 'Cached', num: true, render: (p) => compact(p.cached) },
    { label: 'Fresh', num: true, render: (p) => compact(p.input - p.cached) },
    { label: 'Output', num: true, render: (p) => compact(p.output) },
    { label: 'Claude Code / Codex', render: (p) => thinSplit([{ value: p.claude_code, cls: 'k1' }, { value: p.codex, cls: 'k2' }],
      `Claude Code ${percent(p.claude_code / (p.total || 1))}, Codex ${percent(p.codex / (p.total || 1))}`) },
    { label: 'Top model', key: 'top_model' },
    { label: 'Last active', render: (p) => ago(p.last_active) },
  ], s.by_person, { onRow: (p) => go('people', p.id) }));

  const models = card('Models', 'Select a model to filter everything to it');
  const projects = card('Projects', 'Folder each session ran in (top 15)');
  view.append(h('div', { class: 'grid-2' }, models.el, projects.el));
  barList(models.body, s.by_model.map((m) => ({
    label: m.model, sub: `${TOOL[m.tool] || m.tool} · ${full(m.people)} ${plural(m.people, 'person', 'people')}`,
    value: m.total, tip: breakdown(m.model, m), onClick: () => setFilter('model', m.model),
  })));
  barList(projects.body, s.by_project.map((p) => ({ label: p.project, sub: `${full(p.sessions)} sessions`, value: p.total, tip: breakdown(p.project, p) })));

  const accounts = card('Accounts', 'Claude and ChatGPT accounts seen in the logs. Assign them to people in Team setup.');
  const hours = card('Time of day', 'When the team uses AI, in your time zone');
  view.append(h('div', { class: 'grid-2' }, accounts.el, hours.el));
  accounts.body.append(table([
    { label: 'Account', render: (a) => (a.id === null ? h('span', { class: 'muted', text: 'Unknown account' }) : who(a.label || a.hint || `Account #${a.id}`, a.label ? a.hint : null)) },
    { label: 'Tool', render: (a) => TOOL[a.tool] || a.tool },
    { label: 'Used by', key: 'used_by' },
    { label: 'Tokens', num: true, render: (a) => compact(a.total), title: (a) => `${full(a.total)} tokens` },
    { label: 'Sessions', num: true, render: (a) => full(a.sessions) },
  ], s.by_account));
  if (s.by_account.some((a) => a.id === null)) {
    accounts.body.append(h('p', { class: 'note', text: 'Unknown account: sessions whose logs do not say which account was used, mostly older ones. Sessions started after the tracker is installed always record it.' }));
  }
  const byHour = new Map(s.hour_of_day.map((r) => [r.h, r.total]));
  const hourName = (hr) => new Date(2000, 0, 1, hr).toLocaleTimeString([], { hour: 'numeric' });
  const chartHost = h('div', { class: 'chart-host' });
  hours.body.append(chartHost);
  columns(chartHost, {
    ariaLabel: 'Tokens by hour of day',
    items: Array.from({ length: 24 }, (_, hr) => ({ label: hourName(hr), title: `${hourName(hr)} to ${hourName((hr + 1) % 24)}`, value: byHour.get(hr) || 0 })),
  });
  [...view.querySelectorAll(':scope > .card, :scope > .grid-2, :scope > .grid-3')].forEach((el, i) => el.style.setProperty('--i', String(i + 2)));
}

function renderTimeChart(host, s, keys) {
  const hourly = s.bucket === 'hour';
  const totals = new Map();
  for (const r of s.series) totals.set(r.k, (totals.get(r.k) || 0) + r.total);
  const ordered = state.split === 'token' ? ['cached', 'fresh', 'output'].filter((k) => totals.get(k) > 0)
    : [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const colors = assignColors(state.split, ordered);
  const series = colors.named.map((k) => ({ key: k, label: seriesLabel(state.split, k), cls: colors.cls(k) }));
  if (colors.other.length) series.push({ key: '\u0000other', label: `Other (${colors.other.length})`, cls: 'ko' });
  const otherSet = new Set(colors.other);
  const byBucket = new Map(keys.map((k) => [k, {}]));
  for (const r of s.series) {
    const vals = byBucket.get(r.b);
    if (!vals) continue;
    const key = otherSet.has(r.k) ? '\u0000other' : r.k;
    vals[key] = (vals[key] || 0) + r.total;
  }
  const label = (b) => (hourly
    ? new Date(b * 3600000).toLocaleTimeString([], { hour: 'numeric' })
    : new Date(b * 86400000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }));
  const title = (b) => (hourly
    ? new Date(b * 3600000).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
    : new Date(b * 86400000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }));
  const buckets = keys.map((b) => ({ label: label(b), title: title(b), values: byBucket.get(b) }));

  host.replaceChildren();
  if (state.tableView) {
    host.append(table([
      { label: hourly ? 'Hour' : 'Day', render: (r) => r.title },
      ...series.map((sr) => ({ label: sr.label, num: true, render: (r) => (r.values[sr.key] ? full(r.values[sr.key]) : '–') })),
      { label: 'Total', num: true, render: (r) => full(Object.values(r.values).reduce((a, v) => a + v, 0)) },
    ], buckets.slice().reverse(), { empty: 'No usage in this range.' }));
    return;
  }
  const chartHost = h('div', { class: 'chart-host' });
  let chart = null;
  if (series.length > 1) host.append(legend(series, { onHover: (k) => chart?.highlight(k) }));
  host.append(chartHost);
  chart = stackedColumns(chartHost, {
    buckets, series, ariaLabel: `Tokens per ${hourly ? 'hour' : 'day'}, split by ${SPLITS.find(([k]) => k === state.split)[1].toLowerCase()}`,
  });
}

// ---------------------------------------------------------------- people

function mixItem(key, value) {
  return h('span', { class: 'mix-item' }, h('span', { class: `swatch ${TOKEN_CLS[key]}` }),
    h('span', { class: 'muted', text: `${TOKEN[key].replace(' input', '')} ` }), h('strong', { text: compact(value) }));
}

function personCard(p, i) {
  const fresh = p.input - p.cached;
  const el = h('div', { class: 'person-card', role: 'button', tabindex: 0, 'aria-label': `${p.name}: ${compact(p.total)} tokens, ${p.status.label}` },
    h('div', { class: 'pc-head' }, avatar(p.name), h('div', { class: 'pc-who' },
      h('div', { class: 'pc-name', text: p.name }), h('div', { class: 'pc-team', text: p.team || 'No team' })), liveBadge(p.live)),
    h('div', { class: 'pc-total' }, h('span', { class: 'pc-num', text: compact(p.total) }), h('span', { class: 'muted small', text: 'tokens' })),
    thinSplit(tokenParts(p), `Cached ${compact(p.cached)}, fresh ${compact(fresh)}, output ${compact(p.output)}`),
    h('div', { class: 'pc-mix' }, mixItem('cached', p.cached), mixItem('fresh', fresh), mixItem('output', p.output)),
    h('div', { class: 'pc-meta', text: [`${full(p.chats)} ${plural(p.chats, 'chat', 'chats')}`, p.top_model,
      p.last_active ? `active ${ago(p.last_active)}` : 'no activity in this range'].filter(Boolean).join(' · ') }),
    h('div', { class: 'pc-foot' }, statusPill(p.status)));
  const open = () => go('people', p.id);
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  el.style.setProperty('--i', String(Math.min(i, 30)));
  return el;
}

function renderPeople() {
  const view = $('view');
  view.replaceChildren();
  const list = state.people.people;
  const search = h('input', { class: 'input search', type: 'search', placeholder: 'Search people or teams', value: state.search, 'aria-label': 'Search people or teams' });
  const grid = h('div', { class: 'people-grid' });
  const draw = () => {
    const q = state.search.trim().toLowerCase();
    const shown = list.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.team || '').toLowerCase().includes(q));
    grid.replaceChildren(...(shown.length ? shown.map(personCard) : [h('p', { class: 'empty', text: list.length ? 'Nobody matches that search.' : 'Nobody has joined yet. Share the invite link from Team setup.' })]));
  };
  search.addEventListener('input', () => {
    state.search = search.value;
    view.classList.remove('anim');
    draw();
  });
  const live = list.reduce((a, p) => a + p.live, 0);
  const attention = list.filter((p) => ['bad', 'warn', 'unknown'].includes(p.status.code)).length;
  const notSetUp = list.filter((p) => p.status.code === 'none').length;
  view.append(h('div', { class: 'page-head' },
    h('div', {}, h('h1', { text: 'People' }),
      h('p', { class: 'muted', text: [`${list.length} ${plural(list.length, 'person', 'people')}`, `${live} live ${plural(live, 'chat', 'chats')}`,
        attention ? `${attention} ${plural(attention, 'tracker needs', 'trackers need')} attention` : null,
        notSetUp ? `${notSetUp} not set up yet` : null,
        list.length && !attention && !notSetUp ? 'all trackers reporting' : null].filter(Boolean).join(' · ') })),
    search), grid);
  draw();
}

function deviceRow(d) {
  return h('div', { class: 'device' },
    h('div', {}, h('div', { class: 'cell-main', text: d.hostname || 'Unknown computer' }),
      h('div', { class: 'cell-sub', text: [d.os_user ? `user ${d.os_user}` : null, `tracker ${d.tracker_version || '?'}`].filter(Boolean).join(' · ') })),
    h('div', { class: 'device-right' }, statusPill(d.status),
      h('div', { class: 'cell-sub', text: d.heartbeat_at ? `last report ${ago(d.heartbeat_at)}` : d.last_seen_at ? `last upload ${ago(d.last_seen_at)}` : '' })));
}

function liveRow(c, i) {
  const el = h('div', { class: 'live-row' },
    h('span', { class: 'pulse', 'aria-hidden': 'true' }),
    h('div', { class: 'live-main' }, h('div', { class: 'cell-main', text: `${c.project || '(no project)'} · ${TOOL[c.tool] || c.tool}` }),
      h('div', { class: 'cell-sub', text: [CLIENT[c.client] || c.client, (c.models || '').split(',').filter(Boolean).join(', ')].filter(Boolean).join(' · ') })),
    h('div', { class: 'live-num' }, h('strong', { text: compact(c.last_hour) }), h('span', { class: 'cell-sub', text: 'last hour' })),
    h('div', { class: 'live-num' }, h('strong', { text: compact(c.total) }), h('span', { class: 'cell-sub', text: 'whole chat' })),
    h('div', { class: 'cell-sub live-when', text: [c.background_runs ? `${c.background_runs} background ${plural(c.background_runs, 'run', 'runs')} active` : null,
      `active ${ago(c.last_activity_at)}`].filter(Boolean).join(' · ') }));
  el.style.setProperty('--i', String(i));
  return el;
}

async function loadMoreChats(btn) {
  btn.disabled = true;
  const { p } = rangeParams();
  p.set('offset', String(state.person.chats.length));
  p.set('limit', '30');
  try {
    const more = await api(`/api/v1/people/${state.personId}?${p}`);
    state.person.chats.push(...more.chats);
    state.person.has_more = more.has_more;
    renderView(false);
  } catch (e) {
    if (e.message !== 'signed out') toast(e.message, true);
    btn.disabled = false;
  }
}

function renderPerson(animate) {
  const d = state.person;
  const s = d.summary;
  const view = $('view');
  view.replaceChildren();
  view.append(h('div', { class: 'crumbs' }, h('button', { class: 'btn ghost back', onclick: () => go('people'), text: '← All people' })));
  view.append(h('section', { class: 'card person-hero' },
    h('div', { class: 'ph-left' }, avatar(d.person.name, 'lg'),
      h('div', {}, h('h1', { text: d.person.name }), h('div', { class: 'muted', text: d.person.team || 'No team' }))),
    h('div', { class: 'ph-right' }, liveBadge(d.live.length), statusPill(d.status))));

  const tiles = [
    statTile('Total tokens', s.total, `${compact(s.input)} input + ${compact(s.output)} output`, { animate }),
    statTile('Cached input', s.cached, `${s.input ? percent(s.cached / s.input) : '0%'} of input`, { cls: TOKEN_CLS.cached, animate }),
    statTile('Fresh input', s.input - s.cached, 'not from cache', { cls: TOKEN_CLS.fresh, animate }),
    statTile('Output', s.output, s.reasoning ? `incl. ${compact(s.reasoning)} reasoning` : 'written by the models', { cls: TOKEN_CLS.output, animate }),
    statTile('Chats', s.chats, `${full(s.runs - s.chats)} background runs inside`, { animate, fmt: full }),
    h('div', { class: 'tile' }, h('div', { class: 'tile-label', text: 'Last active' }), h('div', { class: 'tile-value', text: ago(s.last_active) }),
      h('div', { class: 'tile-sub', text: 'in this date range' })),
  ];
  tiles.forEach((tile, i) => tile.style.setProperty('--i', String(i)));
  view.append(h('section', { class: 'kpis six', 'aria-label': 'Totals' }, tiles));

  const mix = card('Token mix', 'Cached input is earlier context read back cheaply; fresh input is processed new');
  view.append(mix.el);
  segmented(mix.body, tokenParts(s), { amounts: true, empty: 'No usage in this range.' });

  if (d.live.length) {
    const live = card('Live now', `Chats with activity in the last ${d.minutes} minutes`);
    live.body.append(h('div', { class: 'live-list' }, d.live.map(liveRow)));
    view.append(live.el);
  }

  const models = card('Models', 'Most used in this date range');
  const comps = card('Computers', 'Is the tracker still reporting from each one?');
  view.append(h('div', { class: 'grid-2' }, models.el, comps.el));
  barList(models.body, d.models.map((m) => ({ label: m.model, sub: TOOL[m.tool] || m.tool, value: m.total })), { empty: 'No usage in this range.' });
  comps.body.append(d.devices.length ? h('div', { class: 'device-list' }, d.devices.map(deviceRow))
    : h('p', { class: 'empty', text: 'No computer set up yet.' }));

  const chats = card('Chats', 'Each main chat, with its sub-agents and auto-review runs counted inside', {
    actions: [legend([{ key: 'm', label: 'Main chat', cls: 'k1' }, { key: 's', label: 'Sub-agents', cls: 'k2' }, { key: 'r', label: 'Auto-review', cls: 'k3' }])],
  });
  chats.body.append(table([
    { label: 'Last active', render: (c) => h('span', { class: 'when' }, Date.now() - Date.parse(c.last_activity_at) < d.minutes * 60000
      ? h('span', { class: 'pulse sm', 'aria-hidden': 'true' }) : null, ago(c.last_activity_at)) },
    { label: 'Chat', render: (c) => who(c.project || '(no project)', [TOOL[c.tool], CLIENT[c.client] || c.client].filter(Boolean).join(' · ')) },
    { label: 'Models', render: (c) => (c.models || '').split(',').filter(Boolean).join(', ') },
    { label: 'Cached', num: true, render: (c) => compact(c.cached) },
    { label: 'Fresh', num: true, render: (c) => compact(c.input - c.cached) },
    { label: 'Output', num: true, render: (c) => compact(c.output) },
    { label: 'Total', num: true, render: (c) => h('div', { class: 'total-cell' }, h('span', { text: compact(c.total) }),
      thinSplit([{ value: c.main_total, cls: 'k1' }, { value: c.subagent_total, cls: 'k2' }, { value: c.review_total, cls: 'k3' }],
        `Main chat ${compact(c.main_total)}, sub-agents ${compact(c.subagent_total)}, auto-review ${compact(c.review_total)}`)),
    title: (c) => `${full(c.total)} tokens` },
    { label: 'Background', render: (c) => [c.subagents ? `${c.subagents} ${plural(c.subagents, 'sub-agent', 'sub-agents')}` : null,
      c.reviews ? `${c.reviews} ${plural(c.reviews, 'auto-review', 'auto-reviews')}` : null].filter(Boolean).join(' · ') || '–' },
  ], d.chats, { empty: 'No chats in this date range.' }));
  if (d.has_more) {
    const more = h('button', { class: 'btn', text: 'Show more chats' });
    more.addEventListener('click', () => loadMoreChats(more));
    chats.body.append(h('div', { class: 'more' }, more));
  }
  view.append(chats.el);
  [...view.querySelectorAll(':scope > .card, :scope > .grid-2')].forEach((el, i) => el.style.setProperty('--i', String(i + 1)));
}

// ---------------------------------------------------------------- team setup

async function change(path, method, body, done) {
  try {
    await api(path, { method, body });
    toast(done);
    state.options = await api('/api/v1/filters');
    await refresh({ withOptions: false });
  } catch (e) {
    if (e.message !== 'signed out') toast(e.message, true);
  }
}

function renderSetup() {
  const a = state.admin;
  const view = $('view');
  view.replaceChildren();

  const link = h('input', { class: 'input mono grow', readonly: true, value: a.invite.join_url, 'aria-label': 'Invite link' });
  const invite = card('Invite teammates', 'Share this link in Slack. Each person enters their name and team, then pastes one command on their Mac or Linux computer (Terminal) or Windows PC (PowerShell). Their past usage is sent too, and every new session is tracked automatically.');
  invite.body.append(h('div', { class: 'row' }, link,
    h('button', { class: 'btn primary', text: 'Copy link', onclick: () => copyText(link.value, 'Invite link copied') }),
    h('button', {
      class: 'btn', text: 'Make a new link',
      onclick: () => {
        if (window.confirm('Make a new invite link? The current link stops working; people who already joined are not affected.')) {
          change('/api/v1/admin/invite/rotate', 'POST', {}, 'New invite link ready');
        }
      },
    })));
  if (!a.invite.public_url_set) {
    invite.body.append(h('p', { class: 'note', text: 'PUBLIC_URL is not set on the server, so this link uses the address you opened the dashboard with.' }));
  }

  const devices = card('Computers', 'Every computer running the tracker, and whether it is still reporting. Revoke one to stop it sending data.');
  devices.body.append(table([
    { label: 'Person', render: (d) => h('div', { class: 'who' }, avatar(d.person, 'sm'), h('span', { text: d.person })) },
    { label: 'Computer', render: (d) => who(d.hostname || 'Unknown computer', d.os_user ? `user ${d.os_user}` : null) },
    { label: 'Status', render: (d) => statusPill(d.status) },
    { label: 'Last report', render: (d) => ago(d.heartbeat_at) },
    { label: 'Last upload', render: (d) => ago(d.last_seen_at) },
    { label: 'Tracker', key: 'tracker_version' },
    { label: '', render: (d) => (d.revoked_at ? h('span', { class: 'muted', text: `Revoked ${ago(d.revoked_at)}` }) : h('button', {
      class: 'btn small danger', text: 'Revoke',
      onclick: () => {
        if (window.confirm(`Revoke ${d.hostname || 'this computer'} (${d.person})? It stops sending usage; past data stays. They can rejoin with a new link.`)) {
          change(`/api/v1/admin/devices/${d.id}`, 'DELETE', undefined, 'Computer revoked');
        }
      },
    })) },
  ], a.devices, { empty: 'No computers yet.' }));
  devices.body.append(h('p', { class: 'note', text: 'Reporting: the 5-minute job ran recently. Background job stopped: only Claude Code is reporting, so someone may have turned the job off. Quiet: no report for a while, usually asleep or switched off. Needs tracker update: run the update command shown in the README.' }));

  const teamNames = h('datalist', { id: 'team-names' }, a.teams.map((tm) => h('option', { value: tm.name })));
  const people = card('People', 'Fix a name or move someone to another team. Their usage history moves with them.');
  people.body.append(teamNames, table([
    { label: 'Name', render: (p) => h('input', { class: 'input', value: p.name, 'data-field': 'name', 'aria-label': `Name for ${p.name}`, maxlength: 80 }) },
    { label: 'Team', render: (p) => h('input', { class: 'input', value: p.team || '', list: 'team-names', placeholder: 'No team', 'data-field': 'team', 'aria-label': `Team for ${p.name}`, maxlength: 60 }) },
    { label: 'Computers', num: true, render: (p) => full(p.devices) },
    { label: 'Last seen', render: (p) => ago(p.last_seen) },
    { label: '', render: (p) => h('button', {
      class: 'btn small', text: 'Save',
      onclick: (e) => {
        const row = e.target.closest('tr');
        const name = row.querySelector('[data-field="name"]').value;
        const team = row.querySelector('[data-field="team"]').value;
        const body = {};
        if (name !== p.name) body.name = name;
        if (team !== (p.team || '')) body.team = team;
        if (!Object.keys(body).length) return toast('Nothing changed');
        return change(`/api/v1/admin/people/${p.id}`, 'PATCH', body, `Saved ${name}`);
      },
    }) },
  ], a.people, { empty: 'Nobody has joined yet. Share the invite link above.' }));

  const teams = card('Teams', 'Rename a team, or remove it (its people move to No team).');
  teams.body.append(table([
    { label: 'Team', render: (tm) => h('input', { class: 'input', value: tm.name, 'aria-label': `Name for team ${tm.name}`, maxlength: 60 }) },
    { label: 'People', num: true, render: (tm) => full(tm.people) },
    { label: '', render: (tm) => h('div', { class: 'row nowrap' },
      h('button', {
        class: 'btn small', text: 'Rename',
        onclick: (e) => change(`/api/v1/admin/teams/${tm.id}`, 'PATCH', { name: e.target.closest('tr').querySelector('input').value }, 'Team renamed'),
      }),
      h('button', {
        class: 'btn small danger', text: 'Remove',
        onclick: () => {
          if (window.confirm(`Remove the team "${tm.name}"? Its ${tm.people} ${plural(tm.people, 'person moves', 'people move')} to No team.`)) {
            change(`/api/v1/admin/teams/${tm.id}`, 'DELETE', undefined, 'Team removed');
          }
        },
      })) },
  ], a.teams, { empty: 'No teams yet. Teams are created when people join.' }));

  const accounts = card('Accounts', 'Every Claude and ChatGPT account seen in the logs. If several people share a computer, assign each account to its owner so usage counts for the right person.');
  const personOptions = [h('option', { value: '', text: 'Whoever owns the computer' }), ...a.people.map((p) => h('option', { value: String(p.id), text: p.name }))];
  accounts.body.append(table([
    { label: 'Account', render: (x) => who(x.hint || `Account #${x.id}`, TOOL[x.tool] || x.tool) },
    { label: 'Label', render: (x) => h('input', { class: 'input', value: x.label || '', placeholder: 'e.g. Work account', 'data-field': 'label', 'aria-label': 'Label', maxlength: 60 }) },
    { label: 'Counts for', render: (x) => {
      const sel = h('select', { class: 'select', 'data-field': 'person', 'aria-label': 'Counts for' }, personOptions.map((o) => o.cloneNode(true)));
      sel.value = x.person_id ? String(x.person_id) : '';
      return sel;
    } },
    { label: 'Seen on', key: 'seen_on' },
    { label: 'Sessions', num: true, render: (x) => full(x.sessions) },
    { label: 'Last used', render: (x) => ago(x.last_seen_at) },
    { label: '', render: (x) => h('button', {
      class: 'btn small', text: 'Save',
      onclick: (e) => {
        const row = e.target.closest('tr');
        const person = row.querySelector('[data-field="person"]').value;
        change(`/api/v1/admin/accounts/${x.id}`, 'PATCH', {
          label: row.querySelector('[data-field="label"]').value, person_id: person ? Number(person) : null,
        }, 'Account saved');
      },
    }) },
  ], a.accounts, { empty: 'No accounts yet. They appear after the first upload.' }));

  const slack = card('Slack summary', a.slack.configured
    ? `Posts yesterday's usage by team and person every day at ${a.slack.time} (server time).`
    : 'Not connected. Add a Slack Incoming Webhook URL as SLACK_WEBHOOK_URL on the server to post a daily summary.');
  const preview = h('pre', { class: 'preview', hidden: true });
  slack.body.append(h('div', { class: 'row' },
    h('button', {
      class: 'btn', text: 'Preview yesterday\'s message',
      onclick: async () => {
        try {
          const r = await api('/api/v1/admin/slack/preview', { method: 'POST' });
          preview.textContent = r.text;
          preview.hidden = false;
        } catch (e) { if (e.message !== 'signed out') toast(e.message, true); }
      },
    }),
    a.slack.configured ? h('button', {
      class: 'btn primary', text: 'Post it to Slack now',
      onclick: () => {
        if (window.confirm('Post yesterday\'s summary to the Slack channel now?')) change('/api/v1/admin/slack/send', 'POST', {}, 'Posted to Slack');
      },
    }) : null), preview);

  view.append(invite.el, devices.el, people.el, h('div', { class: 'grid-2' }, teams.el, slack.el), accounts.el);
  [...view.children].forEach((el, i) => el.style.setProperty('--i', String(i)));
}

// ---------------------------------------------------------------- start

applyTheme(prefs.get('theme', 'auto'));
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.authed && state.tab !== 'setup') renderView(false); }, 150);
});
setInterval(() => {
  if (state.authed && document.visibilityState === 'visible' && state.tab !== 'setup') refresh({ quiet: true, withOptions: false });
}, 30000);
setInterval(stamp, 10000);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTip(); });

fetch('/api/v1/me', { credentials: 'same-origin' })
  .then((r) => r.json())
  .then((me) => (me.authenticated ? showApp() : showLogin()))
  .catch(() => showLogin('Cannot reach the server.'));
