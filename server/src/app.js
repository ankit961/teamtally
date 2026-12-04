import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, StoreError, TOOLS, KINDS, SPLITS, cleanName } from './db.js';
import { sha256, newSecret, safeEqual, signSession, verifySession, RateLimiter } from './auth.js';
import { digest, postToSlack, yesterdayRange } from './slack.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/join': ['join.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/join.js': ['join.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
    + "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const COOKIE = 'teamtally_session';
const SESSION_TTL = 30 * 86400000;
const INSTALL_TTL = 24 * 3600000;
const HOUR_MIN = Math.floor(Date.UTC(2023, 0, 1) / 3600000);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- input checks

const str = (v, max, field) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  return v.slice(0, max);
};
const count = (v, field) => {
  if (v === undefined || v === null) return 0;
  if (!Number.isSafeInteger(v) || v < 0) throw new HttpError(400, `${field} must be a whole number`);
  return v;
};
const isoField = (v, field) => {
  const s = str(v, 20, field);
  if (s && !ISO_RE.test(s)) throw new HttpError(400, `${field} must look like 2026-12-03T10:00:00Z`);
  return s;
};
const accountRef = (v) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object') throw new HttpError(400, 'account must be an object');
  const key = str(v.key, 100, 'account.key');
  if (!key) throw new HttpError(400, 'account.key is required');
  return { key, hint: str(v.hint, 120, 'account.hint') };
};

function segment(s) {
  if (!s || typeof s !== 'object') throw new HttpError(400, 'each segment must be an object');
  if (!TOOLS.includes(s.tool)) throw new HttpError(400, 'unknown tool');
  const kind = s.kind ?? 'main';
  if (!KINDS.includes(kind)) throw new HttpError(400, 'unknown session kind');
  const sessionKey = str(s.session_key, 200, 'session_key');
  if (!sessionKey) throw new HttpError(400, 'session_key is required');
  if (typeof s.segment !== 'string' || !/^[0-9a-f]{1,64}$/.test(s.segment)) throw new HttpError(400, 'segment must be a hex id');
  if (!Array.isArray(s.usage) || s.usage.length > 50000) throw new HttpError(400, 'usage must be a list');
  const maxHour = Math.floor(Date.now() / 3600000) + 48;
  const usage = s.usage.map((r) => {
    const model = str(r?.model, 120, 'model');
    if (!model) throw new HttpError(400, 'model is required');
    if (!Number.isInteger(r.hour) || r.hour < HOUR_MIN || r.hour > maxHour) throw new HttpError(400, 'hour is out of range');
    return {
      model, hour: r.hour, input: count(r.input, 'input'), cached: count(r.cached, 'cached'),
      cache_write: count(r.cache_write, 'cache_write'), output: count(r.output, 'output'),
      reasoning: count(r.reasoning, 'reasoning'), calls: count(r.calls, 'calls'),
    };
  });
  return {
    tool: s.tool, kind, session_key: sessionKey, segment: s.segment, usage,
    parent_key: str(s.parent_key, 200, 'parent_key'), root_key: str(s.root_key, 200, 'root_key'),
    project: str(s.project, 200, 'project'),
    client: str(s.client, 80, 'client'), client_version: str(s.client_version, 80, 'client_version'),
    started_at: isoField(s.started_at, 'started_at'), last_activity_at: isoField(s.last_activity_at, 'last_activity_at'),
    account: accountRef(s.account),
  };
}

function parseQuery(sp) {
  const now = Date.now();
  const from = Date.parse(sp.get('from') ?? '') || now - 7 * 86400000;
  const to = Date.parse(sp.get('to') ?? '') || now;
  if (to <= from || to - from > 400 * 86400000) throw new HttpError(400, 'pick a range of up to 400 days');
  const id = (k, allowNone) => {
    const v = sp.get(k);
    if (!v) return null;
    if (v === 'none' && allowNone) return 'none';
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `bad ${k}`);
    return n;
  };
  const pick = (k, allowed) => (allowed.includes(sp.get(k)) ? sp.get(k) : null);
  const tzo = Math.trunc(Number(sp.get('tzo')) || 0);
  return {
    fromHour: Math.floor(from / 3600000), toHour: Math.ceil(to / 3600000), tzo: Math.max(-840, Math.min(840, tzo)),
    person: id('person'), team: id('team', true), account: id('account', true),
    tool: pick('tool', TOOLS), kind: pick('kind', KINDS), model: (sp.get('model') || '').slice(0, 120) || null,
    split: pick('split', [...Object.keys(SPLITS), 'token']) ?? 'tool', bucket: sp.get('bucket') === 'hour' ? 'hour' : 'day',
  };
}

const pickKeys = (body, keys) => Object.fromEntries(keys.filter((k) => k in body).map((k) => [k, body[k]]));
const deviceInfo = (b) => ({
  hostname: str(b.hostname, 120, 'hostname'), os_user: str(b.os_user, 80, 'os_user'),
  tracker_version: str(b.tracker_version, 40, 'tracker_version'),
});

function readJson(req, limit) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    return Promise.reject(new HttpError(415, 'send JSON'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'request is too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      try {
        const body = raw.length ? JSON.parse(raw) : {};
        resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(data);
}

// ---------------------------------------------------------------- the app

export function createApp(cfg) {
  const store = new Store(cfg.dbPath);
  const secret = cfg.sessionSecret || randomBytes(32).toString('hex');
  store.joinCode(cfg.joinCode, () => newSecret('', 15));
  const limiter = new RateLimiter(30, 10 * 60000);
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, handler, opts });
  };

  const isHttps = (req) => cfg.publicUrl.startsWith('https://')
    || (cfg.trustProxy && req.headers['x-forwarded-proto'] === 'https');
  const clientIp = (req) => (cfg.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim())
    || req.socket.remoteAddress || '?';
  const baseUrl = (req) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const host = String(req.headers.host || 'localhost');
    if (!/^[A-Za-z0-9.\-:[\]]+$/.test(host)) throw new HttpError(400, 'bad host header');
    return `${isHttps(req) ? 'https' : 'http'}://${host}`;
  };
  const cookie = (req, name) => {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
  };
  const loggedIn = (req) => verifySession(secret, cfg.dashboardPassword, cookie(req, COOKIE));
  const setSession = (req, res, value, maxAgeSec) => res.setHeader('Set-Cookie',
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`);
  const joinUrl = (req) => `${baseUrl(req)}/join#code=${encodeURIComponent(store.getMeta('join_code'))}`;
  const checkJoin = (code) => {
    if (!safeEqual(String(code ?? ''), store.getMeta('join_code'))) {
      throw new HttpError(403, 'this join link is not valid any more; ask your admin for the current one');
    }
  };
  const installCommand = (base, code) => {
    const file = '"${TMPDIR:-/tmp}/teamtally-tracker.py"';
    return `curl -fsSL '${base}/tracker.py' -o ${file} && python3 ${file} install --server '${base}' --code '${code}'`;
  };
  // PowerShell. Uses the py launcher that python.org installs; if Python is missing it says how to get it.
  const installCommandWindows = (base, code) => 'if (Get-Command py -ErrorAction SilentlyContinue) { '
    + `$f = "$env:TEMP\\teamtally-tracker.py"; Invoke-WebRequest -UseBasicParsing '${base}/tracker.py' -OutFile $f; `
    + `py -3 $f install --server '${base}' --code '${code}' } else { Write-Host 'Python is needed first. Run: `
    + 'winget install -e --id Python.Python.3.12   then open a new PowerShell window and paste this command again.\' }';
  const yesterdayDigest = () => digest(store, {
    ...yesterdayRange(), showPeople: cfg.slackShowPeople, dashboardUrl: cfg.publicUrl,
  });

  // -- sign-in
  route('GET', '/healthz', () => ({ ok: true }));
  route('POST', '/api/v1/login', ({ req, res, body }) => {
    if (!cfg.dashboardPassword) throw new HttpError(503, 'DASHBOARD_PASSWORD is not set on the server');
    if (!safeEqual(String(body.password ?? ''), cfg.dashboardPassword)) throw new HttpError(401, 'wrong password');
    setSession(req, res, signSession(secret, cfg.dashboardPassword, SESSION_TTL), SESSION_TTL / 1000);
    return { ok: true };
  }, { body: 4096, limited: true });
  route('POST', '/api/v1/logout', ({ req, res }) => {
    setSession(req, res, '', 0);
    return { ok: true };
  }, { body: 1024 });
  route('GET', '/api/v1/me', ({ req }) => ({ authenticated: loggedIn(req) }));

  // -- joining: public, protected by the team join code
  route('POST', '/api/v1/join/teams', ({ body }) => {
    checkJoin(body.code);
    return { teams: store.teamNames() };
  }, { body: 4096, limited: true });
  route('POST', '/api/v1/join', ({ req, body }) => {
    checkJoin(body.code);
    const name = cleanName(body.name, 80);
    const team = cleanName(body.team, 60);
    if (!name) throw new HttpError(400, 'please enter your name');
    if (!team) throw new HttpError(400, 'please choose your team');
    const person = store.upsertPerson(name, team);
    const code = newSecret('ic_', 18);
    const expires = store.createInstallCode(person.id, sha256(code), INSTALL_TTL);
    const base = baseUrl(req);
    return {
      person, expires_at: expires,
      install_command: installCommand(base, code), install_command_windows: installCommandWindows(base, code),
    };
  }, { body: 4096, limited: true });
  route('POST', '/api/v1/install', ({ body }) => {
    const personId = store.consumeInstallCode(sha256(String(body.code ?? '')));
    if (!personId) throw new HttpError(401, 'this install code is invalid, already used or expired; get a new one from the join page');
    const token = newSecret('tt_', 32);
    store.createDevice(personId, sha256(token), deviceInfo(body));
    return { token, person: store.person(personId) };
  }, { body: 4096, limited: true });
  route('POST', '/api/v1/enroll', ({ body }) => {
    checkJoin(body.join_code);
    const name = cleanName(body.name, 80);
    const team = cleanName(body.team, 60);
    if (!name || !team) throw new HttpError(400, 'name and team are required');
    const person = store.upsertPerson(name, team);
    const token = newSecret('tt_', 32);
    store.createDevice(person.id, sha256(token), deviceInfo(body));
    return { token, person };
  }, { body: 4096, limited: true });

  // -- trackers (device token)
  route('POST', '/api/v1/ingest', ({ body, device }) => {
    if (!Array.isArray(body.segments) || body.segments.length > 5000) {
      throw new HttpError(400, 'segments must be a list of up to 5000');
    }
    return store.ingest(device, body.segments.map(segment), deviceInfo(body));
  }, { body: 50e6, auth: 'device' });
  route('POST', '/api/v1/ping', ({ body, device }) => {
    if (!TOOLS.includes(body.tool)) throw new HttpError(400, 'unknown tool');
    const key = str(body.session_key, 200, 'session_key');
    if (!key) throw new HttpError(400, 'session_key is required');
    store.ping(device, { tool: body.tool, session_key: key, project: str(body.project, 200, 'project'), account: accountRef(body.account) });
    return { ok: true };
  }, { body: 8192, auth: 'device' });
  route('POST', '/api/v1/heartbeat', ({ body, device }) => {
    const flag = (v) => (v === true ? 1 : v === false ? 0 : null);
    store.heartbeat(device, {
      trigger: ['schedule', 'hook', 'manual'].includes(body.trigger) ? body.trigger : 'manual',
      hooks: flag(body.hooks), background: flag(body.background), result: str(body.result, 200, 'result'),
      tracker_version: str(body.tracker_version, 40, 'tracker_version'), hostname: str(body.hostname, 120, 'hostname'),
    });
    return { ok: true };
  }, { body: 8192, auth: 'device' });

  // -- dashboard (signed in)
  const D = { auth: 'dashboard' };
  route('GET', '/api/v1/stats', ({ url }) => store.stats(parseQuery(url.searchParams)), D);
  route('GET', '/api/v1/live', ({ url }) => ({
    minutes: cfg.liveMinutes, sessions: store.live(parseQuery(url.searchParams), cfg.liveMinutes),
  }), D);
  route('GET', '/api/v1/sessions', ({ url }) => {
    const sp = url.searchParams;
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(sp.get('limit'))) || 100));
    return { sessions: store.sessions(parseQuery(sp), { limit, sort: sp.get('sort') === 'total' ? 'total' : 'recent' }) };
  }, D);
  route('GET', '/api/v1/filters', () => store.filterOptions(), D);
  route('GET', '/api/v1/people', ({ url }) => ({
    minutes: cfg.liveMinutes, people: store.peopleOverview(parseQuery(url.searchParams), cfg.liveMinutes),
  }), D);
  route('GET', '/api/v1/people/:id', ({ url, params }) => {
    const sp = url.searchParams;
    const offset = Math.max(0, Math.trunc(Number(sp.get('offset'))) || 0);
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(sp.get('limit'))) || 30));
    return { minutes: cfg.liveMinutes, ...store.personDetail(Number(params.id), parseQuery(sp), cfg.liveMinutes, { offset, limit }) };
  }, D);
  route('GET', '/api/v1/admin', ({ req }) => ({
    ...store.admin(),
    invite: { join_url: joinUrl(req), public_url_set: Boolean(cfg.publicUrl) },
    slack: { configured: Boolean(cfg.slackWebhookUrl), time: cfg.slackDigestTime },
  }), D);
  route('PATCH', '/api/v1/admin/people/:id', ({ params, body }) => store.updatePerson(Number(params.id), pickKeys(body, ['name', 'team'])), { ...D, body: 4096 });
  route('PATCH', '/api/v1/admin/accounts/:id', ({ params, body }) => {
    const patch = pickKeys(body, ['label', 'person_id']);
    if ('person_id' in patch && patch.person_id !== null && !Number.isSafeInteger(patch.person_id)) {
      throw new HttpError(400, 'person_id must be a number or null');
    }
    return store.updateAccount(Number(params.id), patch);
  }, { ...D, body: 4096 });
  route('DELETE', '/api/v1/admin/devices/:id', ({ params }) => ({ revoked: store.revokeDevice(Number(params.id)) }), D);
  route('POST', '/api/v1/admin/teams', ({ body }) => {
    const team = store.team(body.name);
    if (!team) throw new HttpError(400, 'team name is required');
    return team;
  }, { ...D, body: 4096 });
  route('PATCH', '/api/v1/admin/teams/:id', ({ params, body }) => store.renameTeam(Number(params.id), body.name), { ...D, body: 4096 });
  route('DELETE', '/api/v1/admin/teams/:id', ({ params }) => ({ deleted: store.deleteTeam(Number(params.id)) }), D);
  route('POST', '/api/v1/admin/invite/rotate', ({ req }) => {
    store.setMeta('join_code', newSecret('', 15));
    return { join_url: joinUrl(req) };
  }, { ...D, body: 1024 });
  route('POST', '/api/v1/admin/slack/preview', () => ({
    text: yesterdayDigest(), configured: Boolean(cfg.slackWebhookUrl),
  }), { ...D, body: 1024 });
  route('POST', '/api/v1/admin/slack/send', async () => {
    if (!cfg.slackWebhookUrl) throw new HttpError(400, 'set SLACK_WEBHOOK_URL on the server first');
    await postToSlack(cfg.slackWebhookUrl, yesterdayDigest());
    return { sent: true };
  }, { ...D, body: 1024 });

  async function serveStatic(req, res, path) {
    let file;
    let type;
    if (path === '/tracker.py') {
      file = cfg.trackerPath;
      type = 'text/x-python; charset=utf-8';
    } else if (STATIC[path]) {
      file = PUBLIC + STATIC[path][0];
      [, type] = STATIC[path];
    } else {
      throw new HttpError(404, 'not found');
    }
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const ctx = { req, res, url, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
      if (r.opts.limited && !limiter.allow(`${clientIp(req)} ${url.pathname}`)) {
        throw new HttpError(429, 'too many attempts; wait a few minutes');
      }
      if (r.opts.auth === 'dashboard') {
        if (!loggedIn(req)) throw new HttpError(401, 'please sign in');
        if (req.method !== 'GET' && req.headers['x-teamtally'] !== '1') throw new HttpError(403, 'missing X-Teamtally header');
      } else if (r.opts.auth === 'device') {
        const bearer = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization || ''));
        ctx.device = bearer ? store.deviceByToken(sha256(bearer[1])) : null;
        if (!ctx.device) throw new HttpError(401, 'unknown or revoked device; reinstall from the join page');
      }
      ctx.body = r.opts.body ? await readJson(req, r.opts.body) : {};
      const out = await r.handler(ctx);
      if (!res.headersSent) send(res, 200, out ?? { ok: true });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, url.pathname);
      return;
    }
    throw new HttpError(404, 'not found');
  }

  const server = createServer((req, res) => {
    const started = Date.now();
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError || e instanceof StoreError ? e.status
        : e?.code === 'ENOENT' ? 404 : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : e.message });
      else res.end();
    }).finally(() => {
      if (!cfg.quiet) console.log(`${req.method} ${String(req.url || '').split('?')[0]} ${res.statusCode} ${Date.now() - started}ms`);
    });
  });

  return {
    server,
    store,
    close: () => new Promise((resolve) => {
      server.close(() => {
        store.close();
        resolve();
      });
      server.closeAllConnections?.();
    }),
  };
}
