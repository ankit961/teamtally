// Try the dashboard with made-up data. Fills a fresh database with teams, people, computers and two months of
// Claude Code and Codex usage, then starts the server. Nothing is sent anywhere.
//
//   npm run demo      then open http://localhost:8787 and sign in with the password "demo"
//
// PORT (default 8787) changes the port. DEMO_DB (default server/data/demo.db) is replaced on every run.
import { createHash, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store, isoSec } from '../src/db.js';

const DAYS = 60;
const HOUR_MS = 3600000;
const VERSION = '1.0.0';

// A small seeded random generator (mulberry32), so every run looks alike.
let seed = 20261204;
function rand() {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
const between = (lo, hi) => lo + rand() * (hi - lo);
const int = (lo, hi) => Math.floor(between(lo, hi + 1));
const pick = (weighted) => {
  let r = rand() * weighted.reduce((a, [, w]) => a + w, 0);
  for (const [v, w] of weighted) {
    r -= w;
    if (r <= 0) return v;
  }
  return weighted[weighted.length - 1][0];
};
const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${hex(4)}-${hex(12)}`;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const mask = (local) => `${local.slice(0, local.length > 3 ? 2 : 1)}•••@example.com`;

// Made-up people. pace: how much they use AI coding tools; codex: the share of their chats in Codex.
const PEOPLE = [
  { name: 'Asha Rao', team: 'Backend', email: 'asha.rao', pace: 1.6, codex: 0.25, projects: ['api-server', 'billing-service'], computers: ["Asha's MacBook Pro"] },
  { name: 'Ben Carter', team: 'Backend', email: 'ben', pace: 0.8, codex: 0.6, projects: ['api-server', 'search-indexer'], computers: ['BEN-DESKTOP'] },
  { name: 'Chen Wei', team: 'Web', email: 'chen.wei', pace: 1.2, codex: 0.15, projects: ['web-app', 'design-system'], computers: ["Chen's MacBook Air", 'chen-mac-mini'] },
  { name: 'Diego Alvarez', team: 'Web', email: 'diego', pace: 0.6, codex: 0.5, projects: ['web-app', 'docs-site'], computers: ["Diego's MacBook Pro"] },
  { name: 'Emma Larsen', team: 'Mobile', email: 'emma.larsen', pace: 1.0, codex: 0.35, projects: ['ios-app', 'android-app'], computers: ["Emma's MacBook Pro"] },
  { name: 'Farah Khan', team: 'Mobile', email: 'farah', pace: 0.7, codex: 0.7, projects: ['android-app'], computers: ['FARAH-LAPTOP'] },
  { name: 'Gabriel Silva', team: 'Data', email: 'gabriel', pace: 0.9, codex: 0.3, projects: ['data-pipeline', 'ml-models'], computers: ["Gabriel's iMac"] },
  { name: 'Hana Sato', team: 'Data', email: 'hana.sato', pace: 0.5, codex: 0.1, projects: ['data-pipeline'], computers: ["Hana's MacBook Air"] },
];
const LIVE = new Set(['Asha Rao', 'Emma Larsen', 'Gabriel Silva']);

const CLAUDE_MODELS = [['claude-opus-5-5', 6], ['claude-sonnet-5-5', 3.5], ['claude-haiku-5-5', 0.5]];
const CLAUDE_HELPERS = [['claude-sonnet-5-5', 3], ['claude-haiku-5-5', 2]];
const CODEX_MODELS = [['gpt-6.2-sol', 7], ['gpt-6.2-astra', 3]];
const CLAUDE_CLIENTS = [['claude-desktop', 5], ['claude-vscode', 3], ['cli', 2]];
const CODEX_CLIENTS = [['Codex Desktop', 5], ['codex_vscode', 3], ['codex_cli_rs', 2]];

function usageRow(tool, model, hour, calls) {
  const context = tool === 'codex' ? between(20000, 70000) : between(30000, 110000) * (model.includes('haiku') ? 0.5 : 1);
  const input = Math.round(calls * context);
  const cached = Math.round(input * (tool === 'codex' ? between(0.72, 0.9) : between(0.86, 0.95)));
  const cacheWrite = tool === 'codex' ? 0 : Math.min(input - cached, Math.round(input * between(0.03, 0.08)));
  const output = Math.round(calls * (tool === 'codex' ? between(400, 2500) : between(250, 1400)));
  const reasoning = Math.round(output * (tool === 'codex' ? between(0.3, 0.65) : between(0.15, 0.45)));
  return { model, hour, input, cached, cache_write: cacheWrite, output, reasoning, calls };
}

// One chat: a main session over a few hours, plus the sub-agents or auto-review runs it started.
function chat(tool, startMs, endMs, project, account) {
  const key = uuid();
  const client = pick(tool === 'codex' ? CODEX_CLIENTS : CLAUDE_CLIENTS);
  const version = tool === 'codex' ? '0.171.0' : '2.1.334';
  const model = pick(tool === 'codex' ? CODEX_MODELS : CLAUDE_MODELS);
  const hours = [];
  for (let h = Math.floor(startMs / HOUR_MS); h <= Math.floor(endMs / HOUR_MS); h += 1) hours.push(h);
  const seg = (kind, sessionKey, parent, rows, from, to) => ({
    tool, kind, session_key: sessionKey, segment: sha(`${sessionKey}#${kind}`).slice(0, 16),
    parent_key: parent, root_key: key, project, client, client_version: version,
    started_at: isoSec(from), last_activity_at: isoSec(to), account, usage: rows,
  });
  const out = [seg('main', key, null, hours.map((h) => usageRow(tool, model, h, int(6, 40))), startMs, endMs)];
  const helpers = tool === 'codex' ? (rand() < 0.35 ? int(1, 2) : 0) : (rand() < 0.5 ? int(1, 4) : 0);
  for (let i = 0; i < helpers; i += 1) {
    const h = hours[int(0, hours.length - 1)];
    const from = Math.max(startMs, h * HOUR_MS);
    const to = Math.min(endMs, from + int(3, 25) * 60000);
    if (tool === 'codex') {
      const review = rand() < 0.6;
      out.push(seg(review ? 'auto_review' : 'subagent', uuid(), review ? null : key,
        [usageRow(tool, review ? 'codex-auto-review' : model, h, int(3, 15))], from, to));
    } else {
      out.push(seg('subagent', `${key}/agent-${hex(16)}`, key, [usageRow(tool, pick(CLAUDE_HELPERS), h, int(5, 30))], from, to));
    }
  }
  return out;
}

function fillDemoData(store) {
  const now = Date.now();
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  let chats = 0;
  for (const p of PEOPLE) {
    const person = store.upsertPerson(p.name, p.team);
    const accounts = {
      claude_code: { key: `e:${sha(`claude|${p.email}@example.com`).slice(0, 16)}`, hint: mask(p.email) },
      codex: { key: `x:${sha(`codex|${p.email}`).slice(0, 16)}`, hint: `ChatGPT account #${sha(`codex|${p.email}`).slice(0, 6)}` },
    };
    const devices = p.computers.map((hostname) => ({
      hostname,
      device: { id: store.createDevice(person.id, sha(randomBytes(16).toString('hex')), { hostname, os_user: p.email.split('.')[0], tracker_version: VERSION }), person_id: person.id },
      segments: [],
    }));
    const add = (tool, from, to) => {
      const d = devices.length > 1 && rand() < 0.3 ? devices[1] : devices[0];
      d.segments.push(...chat(tool, from, to, p.projects[int(0, p.projects.length - 1)], accounts[tool]));
      chats += 1;
    };
    for (let ago = DAYS - 1; ago >= 0; ago -= 1) {
      const day = new Date(today);
      day.setDate(day.getDate() - ago);
      const weekend = day.getDay() === 0 || day.getDay() === 6;
      if (weekend ? rand() > 0.12 : rand() < 0.08) continue;  // most weekends and the odd day off
      const count = Math.max(1, Math.round(between(1, 4) * p.pace * (weekend ? 0.4 : 1)));
      for (let c = 0; c < count; c += 1) {
        const from = day.getTime() + int(9, 18) * HOUR_MS + int(0, 50) * 60000;
        const to = from + int(20, 170) * 60000;
        if (to > now - 20 * 60000) continue;  // today: only chats that are over by now
        add(rand() < p.codex ? 'codex' : 'claude_code', from, to);
      }
    }
    if (LIVE.has(p.name)) {  // a chat still going on, so the live views have something to show
      const to = now - int(1, 6) * 60000;
      add(rand() < p.codex ? 'codex' : 'claude_code', to - int(25, 80) * 60000, to);
    }
    for (const d of devices) {
      store.ingest(d.device, d.segments, { hostname: d.hostname, tracker_version: VERSION });
      store.heartbeat(d.device, { trigger: 'schedule', hooks: 1, background: 1, result: `ok: ${int(3, 40)} files, ${int(40, 900)} replies`, tracker_version: VERSION, hostname: d.hostname });
    }
    // A few computers that need a look, to show the tracker status.
    const ago = (minutes) => isoSec(now - minutes * 60000);
    const first = devices[0].device.id;
    if (p.name === 'Ben Carter') store.run('UPDATE devices SET heartbeat_at = $hb, scheduled_at = $s WHERE id = $id', { hb: ago(3), s: ago(200), id: first });
    if (p.name === 'Hana Sato') store.run('UPDATE devices SET heartbeat_at = $hb, scheduled_at = $hb WHERE id = $id', { hb: ago(370), id: first });
    if (p.name === 'Diego Alvarez') store.run('UPDATE devices SET hooks_ok = 0 WHERE id = $id', { id: first });
  }
  store.upsertPerson('Ivan Petrov', 'Web');  // joined, but hasn't set up a computer yet
  return { people: PEOPLE.length + 1, teams: new Set(PEOPLE.map((p) => p.team)).size, chats };
}

const dbPath = process.env.DEMO_DB || fileURLToPath(new URL('../data/demo.db', import.meta.url));
for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
const store = new Store(dbPath);
const made = fillDemoData(store);
store.close();

const cfg = {
  ...loadConfig(process.env), dbPath, publicUrl: '', dashboardPassword: 'demo', joinCode: 'demo',
  sessionSecret: randomBytes(32).toString('hex'), host: process.env.HOST || '127.0.0.1', quiet: true,
};
const app = createApp(cfg);
app.server.listen(cfg.port, cfg.host, () => {
  const url = `http://${cfg.host === '127.0.0.1' ? 'localhost' : cfg.host}:${cfg.port}`;
  console.log(`Demo data: ${made.people} people in ${made.teams} teams, ${made.chats} chats over ${DAYS} days (all made up).`);
  console.log(`Open ${url} and sign in with the password "demo". The join page is ${url}/join#code=demo`);
  console.log('Press Ctrl+C to stop.');
});
const stop = () => app.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
