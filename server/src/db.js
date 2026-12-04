import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  hostname TEXT,
  os_user TEXT,
  tracker_version TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS install_codes (
  code_hash TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
-- A Claude or ChatGPT account seen in the logs. Assigning it to a person makes its usage
-- count for that person, whichever computer it was used on.
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  tool TEXT NOT NULL,
  account_key TEXT NOT NULL,
  hint TEXT,
  label TEXT,
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
  first_seen_at TEXT,
  last_seen_at TEXT,
  UNIQUE (tool, account_key)
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  tool TEXT NOT NULL,
  session_key TEXT NOT NULL,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'main',
  parent_key TEXT,
  project TEXT,
  client TEXT,
  client_version TEXT,
  started_at TEXT,
  last_activity_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (tool, session_key)
);
-- One row per session, log file (segment), model and hour. input includes cached input;
-- output includes reasoning/thinking. Re-sending a segment replaces its rows.
CREATE TABLE IF NOT EXISTS usage_hourly (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  segment TEXT NOT NULL,
  model TEXT NOT NULL,
  hour INTEGER NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  cached INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  reasoning INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, segment, model, hour)
);
CREATE INDEX IF NOT EXISTS usage_hour_idx ON usage_hourly (hour);
CREATE INDEX IF NOT EXISTS sessions_person_idx ON sessions (person_id);
CREATE INDEX IF NOT EXISTS sessions_activity_idx ON sessions (last_activity_at);
CREATE INDEX IF NOT EXISTS sessions_parent_idx ON sessions (tool, parent_key);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

export const TOOLS = ['claude_code', 'codex'];
export const KINDS = ['main', 'subagent', 'auto_review'];
export const SPLITS = {
  tool: 's.tool',
  model: 'u.model',
  team: "COALESCE(t.name, 'No team')",
  person: 'p.name',
  kind: 's.kind',
  account: "COALESCE(a.label, a.hint, 'Unknown account')",
  project: "COALESCE(s.project, '(no project)')",
};

export const isoSec = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
export const nowIso = () => isoSec(Date.now());

export function cleanName(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export class StoreError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Is a computer's tracker still running? Based on its "I'm alive" signals (heartbeats).
//   scheduled_at: last heartbeat from the 5-minute background job
//   heartbeat_at: last heartbeat from anything (job, Claude Code hook, manual run)
const STATUS_RANK = { none: 0, ok: 1, idle: 2, unknown: 3, warn: 4, bad: 5 };
export function deviceStatus(d, now = Date.now()) {
  if (d.revoked_at) return { code: 'revoked', label: 'Revoked', flags: [] };
  const mins = (iso) => (iso ? (now - Date.parse(iso)) / 60000 : Infinity);
  const flags = d.hooks_ok === 0 ? ['Claude Code hooks removed'] : [];
  if (mins(d.scheduled_at) <= 20) return { code: 'ok', label: 'Reporting', flags };
  if (!d.heartbeat_at) {
    return { code: 'unknown', label: d.last_seen_at ? 'Needs tracker update' : 'Never reported', flags };
  }
  if (mins(d.heartbeat_at) <= 20) return { code: 'warn', label: 'Background job stopped', flags };
  if (mins(d.heartbeat_at) <= 24 * 60) return { code: 'idle', label: 'Quiet (asleep or off)', flags };
  return { code: 'bad', label: 'Not reporting', flags };
}

function worstStatus(devices) {
  const active = devices.filter((d) => d.status.code !== 'revoked');
  if (!active.length) return { code: 'none', label: 'No computer set up', flags: [] };
  return active.reduce((a, d) => (STATUS_RANK[d.status.code] > STATUS_RANK[a.code] ? d.status : a), active[0].status);
}

const TOK = '(u.input + u.output)';
const ROOT = 'COALESCE(s.root_key, s.session_key)';
const CHAT = `s.tool || ':' || ${ROOT}`;
const DEVICE_COLS = `d.id, d.person_id, d.hostname, d.os_user, d.tracker_version, d.created_at, d.last_seen_at,
  d.revoked_at, d.heartbeat_at, d.scheduled_at, d.hooks_ok, d.background_ok, d.last_result`;
// Usage counts for the account's assigned person if there is one, else for the computer's person.
const USAGE_FROM = `FROM usage_hourly u
  JOIN sessions s ON s.id = u.session_id
  LEFT JOIN accounts a ON a.id = s.account_id
  JOIN people p ON p.id = COALESCE(a.person_id, s.person_id)
  LEFT JOIN teams t ON t.id = p.team_id`;
const SESSION_FROM = `FROM sessions s
  LEFT JOIN accounts a ON a.id = s.account_id
  JOIN people p ON p.id = COALESCE(a.person_id, s.person_id)
  LEFT JOIN teams t ON t.id = p.team_id`;
const AGG = `SUM(${TOK}) AS total, SUM(u.input) AS input, SUM(u.cached) AS cached, SUM(u.output) AS output,
  SUM(u.reasoning) AS reasoning, SUM(u.calls) AS calls, COUNT(DISTINCT s.id) AS sessions, COUNT(DISTINCT p.id) AS people`;

function filterSql(q, { usage = true } = {}) {
  const where = [];
  const params = {};
  if (usage) {
    where.push('u.hour >= $from_h AND u.hour < $to_h');
    params.from_h = q.fromHour;
    params.to_h = q.toHour;
    if (q.model) { where.push('u.model = $model'); params.model = q.model; }
  }
  if (q.person) { where.push('p.id = $person'); params.person = q.person; }
  if (q.team === 'none') where.push('p.team_id IS NULL');
  else if (q.team) { where.push('p.team_id = $team'); params.team = q.team; }
  if (q.tool) { where.push('s.tool = $tool'); params.tool = q.tool; }
  if (q.kind) { where.push('s.kind = $kind'); params.kind = q.kind; }
  if (q.account === 'none') where.push('s.account_id IS NULL');
  else if (q.account) { where.push('s.account_id = $account'); params.account = q.account; }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.statements = new Map();
    this.migrate();
  }

  // Bring databases from earlier versions up to date.
  migrate() {
    const has = (table, col) => this.all(`PRAGMA table_info(${table})`).some((c) => c.name === col);
    if (!has('sessions', 'root_key')) this.db.exec('ALTER TABLE sessions ADD COLUMN root_key TEXT');
    for (const [col, type] of [['heartbeat_at', 'TEXT'], ['scheduled_at', 'TEXT'], ['hooks_ok', 'INTEGER'],
      ['background_ok', 'INTEGER'], ['last_result', 'TEXT']]) {
      if (!has('devices', col)) this.db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${type}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_root_idx ON sessions (tool, root_key)');
    this.backfillRoots();
  }

  // Sessions stored before chat grouping: file each one under its top-most parent.
  backfillRoots() {
    const rows = this.all('SELECT id, tool, session_key, parent_key, root_key FROM sessions');
    const pending = rows.filter((r) => !r.root_key);
    if (!pending.length) return;
    const byKey = new Map(rows.map((r) => [`${r.tool}\u0000${r.session_key}`, r]));
    this.tx(() => {
      for (const r of pending) {
        let key = r.session_key;
        let cur = r;
        for (let i = 0; i < 20 && cur?.parent_key; i += 1) {
          key = cur.parent_key;
          cur = byKey.get(`${r.tool}\u0000${cur.parent_key}`);
          if (cur?.root_key) {
            key = cur.root_key;
            break;
          }
        }
        this.run('UPDATE sessions SET root_key = $root WHERE id = $id', { root: key, id: r.id });
      }
    });
  }

  rootOf(tool, key) {
    return this.get(`SELECT COALESCE(root_key, session_key) AS r FROM sessions
      WHERE tool = $tool AND session_key = $key`, { tool, key })?.r ?? key;
  }

  close() {
    this.db.close();
  }

  prep(sql) {
    let st = this.statements.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }

  static bind(p) {
    const out = {};
    for (const [k, v] of Object.entries(p)) out[k] = v === undefined ? null : v;
    return out;
  }

  get(sql, p = {}) { return this.prep(sql).get(Store.bind(p)); }
  all(sql, p = {}) { return this.prep(sql).all(Store.bind(p)); }
  run(sql, p = {}) { return this.prep(sql).run(Store.bind(p)); }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ------------------------------------------------------------ settings

  getMeta(k) { return this.get('SELECT v FROM meta WHERE k = $k', { k })?.v ?? null; }

  setMeta(k, v) {
    this.run('INSERT INTO meta (k, v) VALUES ($k, $v) ON CONFLICT (k) DO UPDATE SET v = excluded.v', { k, v });
  }

  joinCode(initial, generate) {
    let code = this.getMeta('join_code');
    if (!code) {
      code = initial || generate();
      this.setMeta('join_code', code);
    }
    return code;
  }

  // ------------------------------------------------------------ teams, people, devices

  team(name) {
    const clean = cleanName(name, 60);
    if (!clean) return null;
    const key = clean.toLowerCase();
    const row = this.get('SELECT id, name FROM teams WHERE name_key = $key', { key });
    if (row) return { id: row.id, name: row.name };
    const r = this.run('INSERT INTO teams (name, name_key, created_at) VALUES ($name, $key, $now)',
      { name: clean, key, now: nowIso() });
    return { id: Number(r.lastInsertRowid), name: clean };
  }

  teamNames() {
    return this.all('SELECT name FROM teams ORDER BY name COLLATE NOCASE').map((r) => r.name);
  }

  upsertPerson(name, teamName) {
    return this.tx(() => {
      const clean = cleanName(name, 80);
      const key = clean.toLowerCase();
      const team = teamName ? this.team(teamName) : null;
      let row = this.get('SELECT id, team_id FROM people WHERE name_key = $key', { key });
      if (!row) {
        const r = this.run('INSERT INTO people (name, name_key, team_id, created_at) VALUES ($name, $key, $team, $now)',
          { name: clean, key, team: team?.id ?? null, now: nowIso() });
        row = { id: Number(r.lastInsertRowid) };
      } else if (team && row.team_id !== team.id) {
        this.run('UPDATE people SET team_id = $team WHERE id = $id', { team: team.id, id: row.id });
      }
      return this.person(row.id);
    });
  }

  person(id) {
    return this.get(`SELECT p.id, p.name, t.name AS team FROM people p LEFT JOIN teams t ON t.id = p.team_id
      WHERE p.id = $id`, { id }) ?? null;
  }

  createInstallCode(personId, codeHash, ttlMs) {
    const now = Date.now();
    this.run(`INSERT INTO install_codes (code_hash, person_id, created_at, expires_at)
      VALUES ($h, $p, $created, $expires)`, { h: codeHash, p: personId, created: isoSec(now), expires: isoSec(now + ttlMs) });
    return isoSec(now + ttlMs);
  }

  consumeInstallCode(codeHash) {
    return this.tx(() => {
      const now = nowIso();
      const row = this.get(`SELECT person_id FROM install_codes
        WHERE code_hash = $h AND used_at IS NULL AND expires_at > $now`, { h: codeHash, now });
      if (!row) return null;
      this.run('UPDATE install_codes SET used_at = $now WHERE code_hash = $h', { h: codeHash, now });
      return row.person_id;
    });
  }

  createDevice(personId, tokenHash, info) {
    const r = this.run(`INSERT INTO devices (person_id, token_hash, hostname, os_user, tracker_version, created_at, last_seen_at)
      VALUES ($p, $h, $host, $user, $ver, $now, $now)`, {
      p: personId, h: tokenHash, host: info.hostname, user: info.os_user, ver: info.tracker_version, now: nowIso(),
    });
    return Number(r.lastInsertRowid);
  }

  deviceByToken(tokenHash) {
    return this.get('SELECT id, person_id FROM devices WHERE token_hash = $h AND revoked_at IS NULL',
      { h: tokenHash }) ?? null;
  }

  touchDevice(id, info = {}) {
    this.run(`UPDATE devices SET last_seen_at = $now, hostname = COALESCE($host, hostname),
      tracker_version = COALESCE($ver, tracker_version) WHERE id = $id`,
    { id, now: nowIso(), host: info.hostname, ver: info.tracker_version });
  }

  // ------------------------------------------------------------ incoming usage

  account(tool, ref, seenAt) {
    if (!ref) return null;
    this.run(`INSERT INTO accounts (tool, account_key, hint, first_seen_at, last_seen_at)
      VALUES ($tool, $key, $hint, $seen, $seen)
      ON CONFLICT (tool, account_key) DO UPDATE SET
        hint = COALESCE(excluded.hint, accounts.hint),
        first_seen_at = MIN(COALESCE(accounts.first_seen_at, excluded.first_seen_at), excluded.first_seen_at),
        last_seen_at = MAX(COALESCE(accounts.last_seen_at, excluded.last_seen_at), excluded.last_seen_at)`,
    { tool, key: ref.key, hint: ref.hint, seen: seenAt });
    return this.get('SELECT id FROM accounts WHERE tool = $tool AND account_key = $key', { tool, key: ref.key }).id;
  }

  ingest(device, segments, info) {
    const now = nowIso();
    let accepted = 0;
    this.tx(() => {
      for (const s of segments) {
        const existing = this.get('SELECT id FROM sessions WHERE tool = $tool AND session_key = $key',
          { tool: s.tool, key: s.session_key });
        // An empty segment only clears rows sent earlier (for example after a tracker's count-from time
        // moved); it never creates a chat or an account by itself.
        if (!existing && !s.usage.length) {
          accepted += 1;
          continue;
        }
        const accountId = this.account(s.tool, s.account, s.last_activity_at || s.started_at || now);
        // The main chat this session belongs to (itself for a main chat).
        const root = s.root_key || (s.parent_key ? this.rootOf(s.tool, s.parent_key) : s.session_key);
        let sid;
        if (!existing) {
          let acct = accountId;
          if (!acct && s.parent_key) {
            acct = this.get('SELECT account_id FROM sessions WHERE tool = $tool AND session_key = $key',
              { tool: s.tool, key: s.parent_key })?.account_id ?? null;
          }
          sid = Number(this.run(`INSERT INTO sessions (tool, session_key, person_id, device_id, account_id, kind,
              parent_key, root_key, project, client, client_version, started_at, last_activity_at, updated_at)
            VALUES ($tool, $key, $person, $device, $account, $kind, $parent, $root, $project, $client, $cver,
              $started, $last, $now)`, {
            tool: s.tool, key: s.session_key, person: device.person_id, device: device.id, account: acct, kind: s.kind,
            parent: s.parent_key, root, project: s.project, client: s.client, cver: s.client_version,
            started: s.started_at, last: s.last_activity_at, now,
          }).lastInsertRowid);
        } else {
          sid = existing.id;
          this.run(`UPDATE sessions SET person_id = $person, device_id = $device, account_id = COALESCE($account, account_id),
              kind = $kind, parent_key = COALESCE($parent, parent_key), root_key = $root, project = COALESCE($project, project),
              client = COALESCE($client, client), client_version = COALESCE($cver, client_version),
              started_at = CASE WHEN $started IS NULL THEN started_at
                WHEN started_at IS NULL OR $started < started_at THEN $started ELSE started_at END,
              last_activity_at = CASE WHEN $last IS NULL THEN last_activity_at
                WHEN last_activity_at IS NULL OR $last > last_activity_at THEN $last ELSE last_activity_at END,
              updated_at = $now
            WHERE id = $id`, {
            person: device.person_id, device: device.id, account: accountId, kind: s.kind, parent: s.parent_key, root,
            project: s.project, client: s.client, cver: s.client_version, started: s.started_at,
            last: s.last_activity_at, now, id: sid,
          });
        }
        if (accountId) {  // sub-agents inherit the account of the session that started them
          this.run(`UPDATE sessions SET account_id = $account
            WHERE tool = $tool AND parent_key = $key AND account_id IS NULL`, { account: accountId, tool: s.tool, key: s.session_key });
        }
        this.run('DELETE FROM usage_hourly WHERE session_id = $sid AND segment = $seg', { sid, seg: s.segment });
        for (const r of s.usage) {
          this.run(`INSERT INTO usage_hourly (session_id, segment, model, hour, input, cached, cache_write, output, reasoning, calls)
            VALUES ($sid, $seg, $model, $hour, $input, $cached, $cw, $output, $reasoning, $calls)
            ON CONFLICT (session_id, segment, model, hour) DO UPDATE SET
              input = input + excluded.input, cached = cached + excluded.cached, cache_write = cache_write + excluded.cache_write,
              output = output + excluded.output, reasoning = reasoning + excluded.reasoning, calls = calls + excluded.calls`, {
            sid, seg: s.segment, model: r.model, hour: r.hour, input: r.input, cached: r.cached, cw: r.cache_write,
            output: r.output, reasoning: r.reasoning, calls: r.calls,
          });
        }
        accepted += 1;
      }
      this.touchDevice(device.id, info);
    });
    return { accepted };
  }

  ping(device, b) {
    const now = nowIso();
    this.tx(() => {
      const accountId = this.account(b.tool, b.account, now);
      const existing = this.get('SELECT id FROM sessions WHERE tool = $tool AND session_key = $key',
        { tool: b.tool, key: b.session_key });
      if (existing) {
        this.run(`UPDATE sessions SET person_id = $person, device_id = $device, last_activity_at = $now,
            account_id = COALESCE(account_id, $account), project = COALESCE(project, $project), updated_at = $now
          WHERE id = $id`, { person: device.person_id, device: device.id, now, account: accountId, project: b.project, id: existing.id });
      } else {
        this.run(`INSERT INTO sessions (tool, session_key, person_id, device_id, account_id, kind, root_key, project,
            started_at, last_activity_at, updated_at)
          VALUES ($tool, $key, $person, $device, $account, 'main', $key, $project, $now, $now, $now)`, {
          tool: b.tool, key: b.session_key, person: device.person_id, device: device.id, account: accountId,
          project: b.project, now,
        });
      }
      this.touchDevice(device.id);
    });
  }

  heartbeat(device, b) {
    const now = nowIso();
    this.run(`UPDATE devices SET heartbeat_at = $now,
        scheduled_at = CASE WHEN $trigger = 'schedule' THEN $now ELSE scheduled_at END,
        hooks_ok = $hooks, background_ok = $bg, last_result = $result,
        tracker_version = COALESCE($ver, tracker_version), hostname = COALESCE($host, hostname)
      WHERE id = $id`, {
      now, trigger: b.trigger, hooks: b.hooks, bg: b.background, result: b.result,
      ver: b.tracker_version, host: b.hostname, id: device.id,
    });
  }

  // ------------------------------------------------------------ dashboard queries

  stats(q) {
    const w = filterSql(q);
    const totals = this.get(`SELECT COALESCE(SUM(u.input), 0) AS input, COALESCE(SUM(u.cached), 0) AS cached,
        COALESCE(SUM(u.cache_write), 0) AS cache_write, COALESCE(SUM(u.output), 0) AS output,
        COALESCE(SUM(u.reasoning), 0) AS reasoning, COALESCE(SUM(u.calls), 0) AS calls,
        COUNT(DISTINCT s.id) AS sessions, COUNT(DISTINCT ${CHAT}) AS chats, COUNT(DISTINCT p.id) AS people
      ${USAGE_FROM} ${w.sql}`, w.params);
    totals.total = totals.input + totals.output;
    totals.fresh = totals.input - totals.cached;  // input not read from cache

    const span = q.toHour - q.fromHour;
    const wp = filterSql({ ...q, fromHour: q.fromHour - span, toHour: q.fromHour });
    const previous = this.get(`SELECT COALESCE(SUM(${TOK}), 0) AS total, COALESCE(SUM(u.input), 0) AS input,
        COALESCE(SUM(u.cached), 0) AS cached, COALESCE(SUM(u.output), 0) AS output,
        COUNT(DISTINCT s.id) AS sessions, COUNT(DISTINCT ${CHAT}) AS chats, COUNT(DISTINCT p.id) AS people
      ${USAGE_FROM} ${wp.sql}`, wp.params);
    previous.fresh = previous.input - previous.cached;

    const hourly = q.bucket === 'hour';
    const bucket = hourly ? 'u.hour' : 'CAST((u.hour * 60 + CAST($tzo AS INTEGER)) / 1440 AS INTEGER)';
    const bucketParams = hourly ? w.params : { ...w.params, tzo: q.tzo };
    // Fresh input / cached input / output per bucket: feeds the tile trend lines and the "by token type" chart.
    const trend = this.all(`SELECT ${bucket} AS b, SUM(u.input - u.cached) AS fresh, SUM(u.cached) AS cached,
        SUM(u.output) AS output ${USAGE_FROM} ${w.sql} GROUP BY b ORDER BY b`, bucketParams);
    const series = q.split === 'token'
      ? trend.flatMap((r) => [{ b: r.b, k: 'cached', total: r.cached }, { b: r.b, k: 'fresh', total: r.fresh },
        { b: r.b, k: 'output', total: r.output }])
      : this.all(`SELECT ${bucket} AS b, ${SPLITS[q.split] ?? SPLITS.tool} AS k, SUM(${TOK}) AS total,
          SUM(u.output) AS output ${USAGE_FROM} ${w.sql} GROUP BY b, k ORDER BY b`, bucketParams);

    const by = (select, groupBy, limit = '') => this.all(`SELECT ${select}, ${AGG}
      ${USAGE_FROM} ${w.sql} GROUP BY ${groupBy} ORDER BY total DESC ${limit}`, w.params);

    const byPerson = by(`p.id AS id, p.name AS name, t.name AS team,
        SUM(CASE WHEN s.tool = 'claude_code' THEN ${TOK} ELSE 0 END) AS claude_code,
        SUM(CASE WHEN s.tool = 'codex' THEN ${TOK} ELSE 0 END) AS codex,
        MAX(s.last_activity_at) AS last_active`, 'p.id');
    const top = new Map();
    for (const r of this.all(`SELECT p.id AS id, u.model AS model, SUM(${TOK}) AS total
      ${USAGE_FROM} ${w.sql} GROUP BY p.id, u.model`, w.params)) {
      if (!top.has(r.id) || top.get(r.id).total < r.total) top.set(r.id, r);
    }
    for (const p of byPerson) p.top_model = top.get(p.id)?.model ?? null;

    return {
      totals,
      previous,
      split: q.split,
      bucket: q.bucket,
      series,
      trend,
      by_team: by("t.id AS id, COALESCE(t.name, 'No team') AS name", 't.id'),
      by_person: byPerson,
      by_model: by('s.tool AS tool, u.model AS model', 's.tool, u.model'),
      by_kind: by('s.kind AS kind', 's.kind'),
      by_client: by("s.tool AS tool, COALESCE(s.client, 'unknown') AS client", "s.tool, COALESCE(s.client, 'unknown')"),
      by_project: by("COALESCE(s.project, '(no project)') AS project", "COALESCE(s.project, '(no project)')", 'LIMIT 15'),
      by_account: by(`s.account_id AS id, s.tool AS tool, a.hint AS hint, a.label AS label,
          GROUP_CONCAT(DISTINCT p.name) AS used_by`, 's.account_id, s.tool'),
      hour_of_day: this.all(`SELECT ((u.hour * 60 + CAST($tzo AS INTEGER)) / 60) % 24 AS h, SUM(${TOK}) AS total
        ${USAGE_FROM} ${w.sql} GROUP BY h ORDER BY h`, { ...w.params, tzo: q.tzo }),
    };
  }

  live(q, minutes) {
    const w = filterSql(q, { usage: false });
    const since = isoSec(Date.now() - minutes * 60000);
    const recent = Math.floor(Date.now() / 3600000) - 1;
    const where = `${w.sql ? `${w.sql} AND` : 'WHERE'} s.last_activity_at >= $since`;
    return this.all(`SELECT s.id, s.tool, s.kind, s.project, s.client, s.started_at, s.last_activity_at,
        ${ROOT} AS root_key, p.name AS person, t.name AS team, COALESCE(a.label, a.hint) AS account,
        (SELECT GROUP_CONCAT(DISTINCT m.model) FROM usage_hourly m WHERE m.session_id = s.id) AS models,
        (SELECT COALESCE(SUM(m.input + m.output), 0) FROM usage_hourly m WHERE m.session_id = s.id) AS total,
        (SELECT COALESCE(SUM(m.input + m.output), 0) FROM usage_hourly m
          WHERE m.session_id = s.id AND m.hour >= $recent) AS last_hour
      ${SESSION_FROM} ${where} ORDER BY s.last_activity_at DESC LIMIT 200`, { ...w.params, since, recent });
  }

  sessions(q, { limit = 100, sort = 'recent' } = {}) {
    const w = filterSql(q);
    const order = sort === 'total' ? 'total DESC' : 'last_activity_at DESC, total DESC';
    return this.all(`SELECT s.id, s.tool, s.kind, s.project, s.client, s.client_version, s.started_at, s.last_activity_at,
        p.name AS person, t.name AS team, COALESCE(a.label, a.hint) AS account,
        GROUP_CONCAT(DISTINCT u.model) AS models, SUM(u.input) AS input, SUM(u.cached) AS cached,
        SUM(u.output) AS output, SUM(u.reasoning) AS reasoning, SUM(${TOK}) AS total, SUM(u.calls) AS calls
      ${USAGE_FROM} ${w.sql} GROUP BY s.id ORDER BY ${order} LIMIT ${Number(limit)}`, w.params);
  }

  // One card per person: usage in the range, live chats, and whether their trackers are reporting.
  peopleOverview(q, minutes) {
    const w = filterSql({ ...q, person: null });
    const usage = new Map(this.all(`SELECT p.id AS id, SUM(${TOK}) AS total, SUM(u.input) AS input,
        SUM(u.cached) AS cached, SUM(u.output) AS output,
        SUM(CASE WHEN s.tool = 'claude_code' THEN ${TOK} ELSE 0 END) AS claude_code,
        SUM(CASE WHEN s.tool = 'codex' THEN ${TOK} ELSE 0 END) AS codex,
        COUNT(DISTINCT ${CHAT}) AS chats, COUNT(DISTINCT s.id) AS runs, MAX(s.last_activity_at) AS last_active
      ${USAGE_FROM} ${w.sql} GROUP BY p.id`, w.params).map((r) => [r.id, r]));
    const top = new Map();
    for (const r of this.all(`SELECT p.id AS id, u.model AS model, SUM(${TOK}) AS total
      ${USAGE_FROM} ${w.sql} GROUP BY p.id, u.model`, w.params)) {
      if (!top.has(r.id) || top.get(r.id).total < r.total) top.set(r.id, r);
    }
    const since = isoSec(Date.now() - minutes * 60000);
    const live = new Map(this.all(`SELECT COALESCE(a.person_id, s.person_id) AS id, COUNT(DISTINCT ${CHAT}) AS live
      FROM sessions s LEFT JOIN accounts a ON a.id = s.account_id
      WHERE s.last_activity_at >= $since GROUP BY 1`, { since }).map((r) => [r.id, r.live]));
    const devices = new Map();
    for (const d of this.all(`SELECT ${DEVICE_COLS} FROM devices d ORDER BY d.last_seen_at DESC`)) {
      const list = devices.get(d.person_id) || [];
      list.push({ ...d, status: deviceStatus(d) });
      devices.set(d.person_id, list);
    }
    const teamWhere = q.team === 'none' ? 'WHERE p.team_id IS NULL' : q.team ? 'WHERE p.team_id = $team' : '';
    const people = this.all(`SELECT p.id, p.name, t.name AS team FROM people p LEFT JOIN teams t ON t.id = p.team_id
      ${teamWhere} ORDER BY p.name COLLATE NOCASE`, q.team && q.team !== 'none' ? { team: q.team } : {});
    const zero = { total: 0, input: 0, cached: 0, output: 0, claude_code: 0, codex: 0, chats: 0, runs: 0, last_active: null };
    return people.map((p) => {
      const ds = devices.get(p.id) || [];
      return {
        ...zero, ...(usage.get(p.id) || {}), id: p.id, name: p.name, team: p.team,
        top_model: top.get(p.id)?.model ?? null, live: live.get(p.id) || 0, devices: ds, status: worstStatus(ds),
      };
    }).sort((a, b) => (b.live > 0) - (a.live > 0) || b.total - a.total || a.name.localeCompare(b.name));
  }

  // One person: totals, top models, live chats, chats (sub-agents and auto-review rolled in), computers.
  personDetail(personId, q, minutes, { offset = 0, limit = 30 } = {}) {
    const person = this.person(personId);
    if (!person) throw new StoreError(404, 'person not found');
    const w = filterSql({ ...q, person: personId });
    const summary = this.get(`SELECT COALESCE(SUM(${TOK}), 0) AS total, COALESCE(SUM(u.input), 0) AS input,
        COALESCE(SUM(u.cached), 0) AS cached, COALESCE(SUM(u.output), 0) AS output,
        COALESCE(SUM(u.reasoning), 0) AS reasoning, COUNT(DISTINCT ${CHAT}) AS chats,
        COUNT(DISTINCT s.id) AS runs, MAX(s.last_activity_at) AS last_active ${USAGE_FROM} ${w.sql}`, w.params);
    const models = this.all(`SELECT s.tool AS tool, u.model AS model, SUM(${TOK}) AS total
      ${USAGE_FROM} ${w.sql} GROUP BY s.tool, u.model ORDER BY total DESC LIMIT 8`, w.params);
    const chats = this.all(`SELECT s.tool AS tool, ${ROOT} AS root,
        COALESCE(MAX(CASE WHEN s.kind = 'main' THEN s.project END), MAX(s.project)) AS project,
        COALESCE(MAX(CASE WHEN s.kind = 'main' THEN s.client END), MAX(s.client)) AS client,
        COALESCE(MAX(CASE WHEN s.kind = 'main' THEN COALESCE(a.label, a.hint) END),
          MAX(COALESCE(a.label, a.hint))) AS account,
        GROUP_CONCAT(DISTINCT u.model) AS models, MIN(s.started_at) AS started_at,
        MAX(s.last_activity_at) AS last_activity_at,
        SUM(${TOK}) AS total, SUM(u.input) AS input, SUM(u.cached) AS cached, SUM(u.output) AS output,
        SUM(CASE WHEN s.kind = 'main' THEN ${TOK} ELSE 0 END) AS main_total,
        COUNT(DISTINCT CASE WHEN s.kind = 'subagent' THEN s.id END) AS subagents,
        SUM(CASE WHEN s.kind = 'subagent' THEN ${TOK} ELSE 0 END) AS subagent_total,
        COUNT(DISTINCT CASE WHEN s.kind = 'auto_review' THEN s.id END) AS reviews,
        SUM(CASE WHEN s.kind = 'auto_review' THEN ${TOK} ELSE 0 END) AS review_total
      ${USAGE_FROM} ${w.sql} GROUP BY s.tool, ${ROOT} ORDER BY last_activity_at DESC
      LIMIT ${Number(limit) + 1} OFFSET ${Number(offset)}`, w.params);
    const since = isoSec(Date.now() - minutes * 60000);
    const recent = Math.floor(Date.now() / 3600000) - 1;
    const live = this.all(`SELECT s.tool AS tool, ${ROOT} AS root,
        COALESCE(MAX(CASE WHEN s.kind = 'main' THEN s.project END), MAX(s.project)) AS project,
        COALESCE(MAX(CASE WHEN s.kind = 'main' THEN s.client END), MAX(s.client)) AS client,
        MIN(s.started_at) AS started_at, MAX(s.last_activity_at) AS last_activity_at,
        SUM(CASE WHEN s.kind <> 'main' THEN 1 ELSE 0 END) AS background_runs
      FROM sessions s LEFT JOIN accounts a ON a.id = s.account_id
      WHERE COALESCE(a.person_id, s.person_id) = $person AND s.last_activity_at >= $since
      GROUP BY s.tool, ${ROOT} ORDER BY last_activity_at DESC`, { person: personId, since });
    for (const c of live) {
      Object.assign(c, this.get(`SELECT
          COALESCE(SUM(CASE WHEN m.hour >= $recent THEN m.input + m.output ELSE 0 END), 0) AS last_hour,
          COALESCE(SUM(m.input + m.output), 0) AS total, GROUP_CONCAT(DISTINCT m.model) AS models
        FROM usage_hourly m JOIN sessions s ON s.id = m.session_id
        WHERE s.tool = $tool AND s.root_key = $root`, { recent, tool: c.tool, root: c.root }));
    }
    const devices = this.all(`SELECT ${DEVICE_COLS} FROM devices d WHERE d.person_id = $p
      ORDER BY d.revoked_at IS NOT NULL, d.last_seen_at DESC`, { p: personId })
      .map((d) => ({ ...d, status: deviceStatus(d) }));
    return {
      person, summary, models, live, chats: chats.slice(0, limit), has_more: chats.length > limit,
      devices, status: worstStatus(devices),
    };
  }

  filterOptions() {
    return {
      people: this.all('SELECT id, name, team_id FROM people ORDER BY name COLLATE NOCASE'),
      teams: this.all('SELECT id, name FROM teams ORDER BY name COLLATE NOCASE'),
      models: this.all(`SELECT DISTINCT s.tool AS tool, u.model AS model FROM usage_hourly u
        JOIN sessions s ON s.id = u.session_id ORDER BY 1, 2`),
      accounts: this.all(`SELECT id, tool, COALESCE(label, hint, 'account #' || id) AS name FROM accounts
        ORDER BY tool, name`),
    };
  }

  // ------------------------------------------------------------ admin

  admin() {
    return {
      teams: this.all(`SELECT t.id, t.name, (SELECT COUNT(*) FROM people p WHERE p.team_id = t.id) AS people
        FROM teams t ORDER BY t.name COLLATE NOCASE`),
      people: this.all(`SELECT p.id, p.name, p.team_id, t.name AS team, p.created_at,
          (SELECT MAX(d.last_seen_at) FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL) AS last_seen,
          (SELECT COUNT(*) FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL) AS devices
        FROM people p LEFT JOIN teams t ON t.id = p.team_id ORDER BY p.name COLLATE NOCASE`),
      devices: this.all(`SELECT ${DEVICE_COLS}, p.name AS person
        FROM devices d JOIN people p ON p.id = d.person_id ORDER BY d.revoked_at IS NOT NULL, d.last_seen_at DESC`)
        .map((d) => ({ ...d, status: deviceStatus(d) })),
      accounts: this.all(`SELECT a.id, a.tool, a.hint, a.label, a.person_id, a.first_seen_at, a.last_seen_at,
          (SELECT GROUP_CONCAT(DISTINCT p2.name) FROM sessions s2 JOIN people p2 ON p2.id = s2.person_id
            WHERE s2.account_id = a.id) AS seen_on,
          (SELECT COUNT(*) FROM sessions s3 WHERE s3.account_id = a.id) AS sessions
        FROM accounts a ORDER BY a.last_seen_at DESC`),
    };
  }

  updatePerson(id, { name, team }) {
    return this.tx(() => {
      if (!this.get('SELECT id FROM people WHERE id = $id', { id })) throw new StoreError(404, 'person not found');
      if (name !== undefined) {
        const clean = cleanName(name, 80);
        if (!clean) throw new StoreError(400, 'name is required');
        const key = clean.toLowerCase();
        if (this.get('SELECT id FROM people WHERE name_key = $key AND id != $id', { key, id })) {
          throw new StoreError(409, 'someone already has that name');
        }
        this.run('UPDATE people SET name = $name, name_key = $key WHERE id = $id', { name: clean, key, id });
      }
      if (team !== undefined) {
        const t = team ? this.team(team) : null;
        this.run('UPDATE people SET team_id = $team WHERE id = $id', { team: t?.id ?? null, id });
      }
      return this.person(id);
    });
  }

  updateAccount(id, { label, person_id: personId }) {
    if (!this.get('SELECT id FROM accounts WHERE id = $id', { id })) throw new StoreError(404, 'account not found');
    if (label !== undefined) {
      this.run('UPDATE accounts SET label = $label WHERE id = $id', { label: cleanName(label ?? '', 60) || null, id });
    }
    if (personId !== undefined) {
      if (personId !== null && !this.get('SELECT id FROM people WHERE id = $id', { id: personId })) {
        throw new StoreError(400, 'person not found');
      }
      this.run('UPDATE accounts SET person_id = $p WHERE id = $id', { p: personId, id });
    }
    return this.get('SELECT id, tool, hint, label, person_id FROM accounts WHERE id = $id', { id });
  }

  revokeDevice(id) {
    return this.run('UPDATE devices SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL',
      { now: nowIso(), id }).changes > 0;
  }

  renameTeam(id, name) {
    const clean = cleanName(name, 60);
    if (!clean) throw new StoreError(400, 'team name is required');
    const key = clean.toLowerCase();
    if (this.get('SELECT id FROM teams WHERE name_key = $key AND id != $id', { key, id })) {
      throw new StoreError(409, 'a team with that name already exists');
    }
    if (this.run('UPDATE teams SET name = $name, name_key = $key WHERE id = $id', { name: clean, key, id }).changes === 0) {
      throw new StoreError(404, 'team not found');
    }
    return { id, name: clean };
  }

  deleteTeam(id) {
    return this.run('DELETE FROM teams WHERE id = $id', { id }).changes > 0;
  }
}
