#!/usr/bin/env python3
"""Teamtally tracker: the per-computer agent for a Teamtally server.

Reads the local logs of Claude Code and Codex (desktop apps, IDE extensions and CLI),
works out token usage per model and hour, and sends it to your team's server.

Sent:   tool, model, hour, token counts, session ids, project folder name, app name and
        version, and the signed-in account as a scrambled id plus a masked email.
Never:  prompts, replies, code, file paths, git details, passwords or sign-in tokens.

  python3 tracker.py install --server URL --code CODE      one-time setup (from the join page)
  python3 tracker.py scan [--since 30d|all] [--dry-run]    read new log data and upload it
  python3 tracker.py status                                show setup and last run
  python3 tracker.py count-from now|2026-12-04|off         send only usage from that time on
  python3 tracker.py update                                get the latest tracker from your server
  python3 tracker.py uninstall [--purge]                   remove hooks and background job

Needs only the Python 3.9+ standard library (macOS ships it with the developer tools).
"""
from __future__ import annotations

import argparse
import calendar
import getpass
import hashlib
import json
import os
import plistlib
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None
try:
    import msvcrt
except ImportError:  # macOS / Linux
    msvcrt = None
from xml.sax.saxutils import escape as xml_escape

VERSION = "1.0.0"
HOME = Path.home()
BASE = Path(os.environ.get("TEAMTALLY_HOME") or HOME / ".teamtally")
CONFIG_PATH = BASE / "config.json"
STATE_PATH = BASE / "state.db"
LOCK_PATH = BASE / "scan.lock"
LOG_PATH = BASE / "tracker.log"
SCRIPT_PATH = BASE / "tracker.py"
LABEL = "com.teamtally.scan"
PLIST_PATH = HOME / "Library" / "LaunchAgents" / (LABEL + ".plist")
TASK_NAME = "Teamtally tracker"  # Windows Task Scheduler
IS_WINDOWS = os.name == "nt"
IS_MAC = sys.platform == "darwin"
CLAUDE_SETTINGS = HOME / ".claude" / "settings.json"
HOOK_MARK = "teamtally"
BATCH_SEGMENTS = 250
SCAN_INTERVAL = 300
# An account change is noticed by the scan that the session-start hook triggers, a few seconds
# after the session starts; allow that much slack when matching sessions to the signed-in account.
ACCOUNT_SLACK_SECONDS = 120
CODEX_FIELDS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens",
                "output_tokens", "reasoning_output_tokens")


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__("%s: %s" % (status or "network error", message))
        self.status = status


# ---------------------------------------------------------------- small helpers

def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t)) if t is not None else None


def ts_epoch(s):
    """Parse '2026-12-03T08:59:19.718Z' (or with an offset) to epoch seconds, fast."""
    if not isinstance(s, str) or len(s) < 19:
        return None
    try:
        t = calendar.timegm((int(s[0:4]), int(s[5:7]), int(s[8:10]),
                             int(s[11:13]), int(s[14:16]), int(s[17:19]), 0, 0, 0))
    except ValueError:
        return None
    tail = s[19:]
    i = 0
    if tail.startswith("."):
        i = 1
        while i < len(tail) and tail[i].isdigit():
            i += 1
    tz = tail[i:]
    if len(tz) >= 6 and tz[0] in "+-":
        try:
            off = int(tz[1:3]) * 3600 + int(tz[4:6]) * 60
        except ValueError:
            off = 0
        t = t - off if tz[0] == "+" else t + off
    return t


def num(v):
    try:
        x = int(v)
    except (TypeError, ValueError):
        return 0
    return x if x > 0 else 0


def sha(s, n=16):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:n]


def h63(s):
    return int.from_bytes(hashlib.blake2b(s.encode("utf-8"), digest_size=8).digest(), "big") >> 1


def loads(raw):
    try:
        return json.loads(raw)
    except ValueError:
        return None


EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+")


def find_email(text):
    """Claude Code stores the email inside a sentence ("The user's email address is ..."); pull it out."""
    if not isinstance(text, str):
        return None
    m = EMAIL_RE.search(text)
    return m.group(0).rstrip(".") if m else None


def mask_email(email):
    email = email.strip()
    local, _, domain = email.partition("@")
    keep = 2 if len(local) > 3 else 1
    return local[:keep] + "•••" + ("@" + domain.lower() if domain else "")


def fmt(n):
    for div, unit in ((1e9, "B"), (1e6, "M"), (1e3, "k")):
        if n >= div:
            return ("%.1f" % (n / div)).rstrip("0").rstrip(".") + unit
    return str(int(n))


def hostname():
    """The computer's friendly name; on a Mac plain hostnames are often just an IP address."""
    if IS_MAC:
        try:
            r = subprocess.run(["scutil", "--get", "ComputerName"], capture_output=True, text=True, timeout=5)
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()[:120]
        except (OSError, subprocess.SubprocessError):
            pass
    if IS_WINDOWS and os.environ.get("COMPUTERNAME"):
        return os.environ["COMPUTERNAME"][:120]
    name = socket.gethostname() or "unknown"
    return name[:-6] if name.endswith(".local") else name


def log(msg, quiet=False):
    if not quiet:
        print(msg)
    try:
        BASE.mkdir(parents=True, exist_ok=True)
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 5_000_000:
            LOG_PATH.replace(LOG_PATH.with_name("tracker.log.1"))
        with open(LOG_PATH, "a") as fh:
            fh.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except OSError:
        pass


def load_config():
    try:
        return json.loads(CONFIG_PATH.read_text())
    except (OSError, ValueError):
        return None


def write_private(path, data: bytes, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def save_config(cfg):
    write_private(CONFIG_PATH, json.dumps(cfg, indent=2).encode("utf-8"))


def http_post(server, path, body, token=None, timeout=60):
    data = json.dumps(body, separators=(",", ":")).encode("utf-8")
    headers = {"Content-Type": "application/json", "User-Agent": "teamtally-tracker/" + VERSION}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(server.rstrip("/") + path, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = (json.loads(e.read() or b"{}") or {}).get("error", "")
        except Exception:
            pass
        raise ApiError(e.code, detail or e.reason)
    except (urllib.error.URLError, OSError) as e:
        raise ApiError(0, str(getattr(e, "reason", e)))
    return json.loads(raw) if raw else {}


# ---------------------------------------------------------------- where the logs live

def _dirs(env_name, pattern, subdirs, extra_env):
    env = os.environ.get(env_name)
    if env is not None:
        return [Path(p) for p in env.split(os.pathsep) if p]
    candidates = sorted(HOME.glob(pattern))
    extra = os.environ.get(extra_env)
    if extra:
        candidates.append(Path(extra).expanduser())
    found = []
    for d in candidates:
        if not d.is_dir():
            continue
        for sub in subdirs:
            p = d / sub
            if p.is_dir() and p not in found:
                found.append(p)
    return found


def claude_roots():
    """~/.claude/projects plus any extra config folders (e.g. ~/.claude-work/projects)."""
    return _dirs("TEAMTALLY_CLAUDE_DIRS", ".claude*", ("projects",), "CLAUDE_CONFIG_DIR")


def codex_roots():
    """~/.codex/sessions and archived_sessions, plus extra folders such as ~/.codex-work."""
    return _dirs("TEAMTALLY_CODEX_DIRS", ".codex*", ("sessions", "archived_sessions"), "CODEX_HOME")


def claude_account_file(projects_root):
    cfg_dir = Path(projects_root).parent
    if cfg_dir == HOME / ".claude":
        return HOME / ".claude.json"
    return cfg_dir / ".claude.json"


def list_log_files():
    out = []
    for root in claude_roots():
        try:
            projects = list(os.scandir(root))
        except OSError:
            continue
        for proj in projects:
            if not proj.is_dir():
                continue
            try:
                entries = list(os.scandir(proj.path))
            except OSError:
                continue
            for e in entries:
                if e.name.endswith(".jsonl") and e.is_file():
                    out.append(("claude_code", "main", e.path, str(root)))
                elif e.is_dir():
                    # <session>/subagents/*.jsonl, and workflow agents in <session>/subagents/workflows/wf_*/
                    sub = os.path.join(e.path, "subagents")
                    if not os.path.isdir(sub):
                        continue
                    for dirpath, _dirs_, files in os.walk(sub):
                        for name in files:
                            if name.endswith(".jsonl"):
                                out.append(("claude_code", "subagent", os.path.join(dirpath, name), str(root)))
    for root in codex_roots():
        for dirpath, _dirs_, files in os.walk(root):
            for name in files:
                if name.endswith(".jsonl"):
                    out.append(("codex", None, os.path.join(dirpath, name), str(root)))
    return out


# ---------------------------------------------------------------- local state

def open_state():
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(str(STATE_PATH), timeout=30)
    db.executescript(
        """
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL,
            size INTEGER NOT NULL DEFAULT -1, mtime_ns INTEGER NOT NULL DEFAULT -1, sent INTEGER NOT NULL DEFAULT 0);
        -- which log file "owns" each model reply, so a reply copied into several files counts once
        CREATE TABLE IF NOT EXISTS seen (k INTEGER PRIMARY KEY, file_id INTEGER NOT NULL);
        -- which Claude account was signed in, and from when (per config folder)
        CREATE TABLE IF NOT EXISTS timeline (ts INTEGER NOT NULL, root TEXT NOT NULL,
            email TEXT, org TEXT, org_name TEXT);
        CREATE TABLE IF NOT EXISTS orgs (org TEXT PRIMARY KEY, email TEXT, org_name TEXT,
            ambiguous INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
        """
    )
    return db


class Claimer:
    """claim(key) -> True if this reply should be counted in the current file."""

    def __init__(self, db):
        self.db = db
        self.file_id = None

    def __call__(self, key):
        k = h63(key)
        row = self.db.execute("SELECT file_id FROM seen WHERE k = ?", (k,)).fetchone()
        if row is None:
            self.db.execute("INSERT INTO seen (k, file_id) VALUES (?, ?)", (k, self.file_id))
            return True
        return row[0] == self.file_id


def kv_set(db, k, v):
    db.execute("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", (k, v))


def request_full_resend():
    """Make the next scan re-read every log file once. Each request gets its own value, so a scan that was
    already running with the old settings doesn't clear a request made while it ran."""
    db = open_state()
    try:
        kv_set(db, "force_full", str(time.time_ns()))
        db.commit()
    finally:
        db.close()


def kv_get(db, k):
    row = db.execute("SELECT v FROM kv WHERE k = ?", (k,)).fetchone()
    return row[0] if row else None


# ---------------------------------------------------------------- accounts

def read_claude_account(account_file):
    try:
        with open(account_file, "rb") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    acct = data.get("oauthAccount") if isinstance(data, dict) else None
    if not isinstance(acct, dict):
        return None
    email, org, org_name = acct.get("emailAddress"), acct.get("organizationUuid"), acct.get("organizationName")
    email = find_email(email)
    org = org if isinstance(org, str) and org else None
    if not (email or org):
        return None
    return {"email": email, "org": org, "org_name": org_name if isinstance(org_name, str) else None}


def learn_org(db, org, email, org_name=None):
    row = db.execute("SELECT email, ambiguous FROM orgs WHERE org = ?", (org,)).fetchone()
    if row is None:
        db.execute("INSERT INTO orgs (org, email, org_name) VALUES (?, ?, ?)", (org, email, org_name))
    elif row[0] != email and not row[1]:
        db.execute("UPDATE orgs SET ambiguous = 1 WHERE org = ?", (org,))
    if org_name:
        db.execute("UPDATE orgs SET org_name = ? WHERE org = ?", (org_name, org))


def record_claude_accounts(db, roots, at=None):
    """Note which Claude account is signed in right now, for each Claude config folder."""
    t = int(at if at is not None else time.time())
    for root in roots:
        acct = read_claude_account(claude_account_file(root))
        if not acct:
            continue
        last = db.execute("SELECT email, org FROM timeline WHERE root = ? ORDER BY ts DESC LIMIT 1",
                          (str(root),)).fetchone()
        if last is None or last[0] != acct["email"] or last[1] != acct["org"]:
            db.execute("INSERT INTO timeline (ts, root, email, org, org_name) VALUES (?, ?, ?, ?, ?)",
                       (t, str(root), acct["email"], acct["org"], acct["org_name"]))
        if acct["email"] and acct["org"]:
            learn_org(db, acct["org"], acct["email"], acct["org_name"])


def claude_account_ref(email=None, org=None, org_name=None):
    if email:
        return {"key": "e:" + sha("claude|" + email.strip().lower()), "hint": mask_email(email)}
    if org:
        return {"key": "o:" + sha("claude-org|" + org),
                "hint": "Claude org " + (org_name or "#" + sha(org)[:6])}
    return None


def resolve_claude_account(db, email, org, root, start):
    """What the session's own log says wins; the signed-in account timeline only fills gaps."""
    org_name = None
    if not email and org:
        row = db.execute("SELECT email, org_name, ambiguous FROM orgs WHERE org = ?", (org,)).fetchone()
        if row:
            org_name = row[1]
            if not row[2]:
                email = row[0]
    if not email and start is not None:
        row = db.execute(
            "SELECT email, org, org_name FROM timeline WHERE root = ? AND ts <= ? ORDER BY ts DESC LIMIT 1",
            (root, int(start) + ACCOUNT_SLACK_SECONDS)).fetchone()
        if row and (org is None or row[1] == org):  # ignore a signed-in account from a different org
            email, org, org_name = row[0], org or row[1], org_name or row[2]
    return claude_account_ref(email, org, org_name)


# ---------------------------------------------------------------- Claude Code logs

def claude_usage(u):
    """-> [input incl. cache, cache reads, cache writes, output incl. thinking, thinking]"""
    inp, cr, cw, out = (num(u.get("input_tokens")), num(u.get("cache_read_input_tokens")),
                        num(u.get("cache_creation_input_tokens")), num(u.get("output_tokens")))
    its = u.get("iterations")
    if isinstance(its, list) and len(its) > 1:
        s = [0, 0, 0, 0]
        for it in its:
            if isinstance(it, dict):
                s[0] += num(it.get("input_tokens"))
                s[1] += num(it.get("cache_read_input_tokens"))
                s[2] += num(it.get("cache_creation_input_tokens"))
                s[3] += num(it.get("output_tokens"))
        inp, cr, cw, out = max(inp, s[0]), max(cr, s[1]), max(cw, s[2]), max(out, s[3])
    det = u.get("output_tokens_details")
    think = num(det.get("thinking_tokens") or det.get("reasoning_tokens")) if isinstance(det, dict) else 0
    return [inp + cr + cw, cr, cw, out, min(think, out)]


def parse_claude(path):
    msgs = {}  # reply id -> [ts, model, sidechain, input, cached, cache_write, output, reasoning]
    meta = {"session": None, "agent": None, "cwd": None, "entry": None, "version": None,
            "email": None, "org": None}
    with open(path, "rb") as fh:
        for raw in fh:
            if b'"type":"assistant"' in raw:
                obj = loads(raw)
                if not isinstance(obj, dict) or obj.get("type") != "assistant":
                    continue
                msg = obj.get("message")
                if not isinstance(msg, dict):
                    continue
                usage, model = msg.get("usage"), msg.get("model")
                if not isinstance(usage, dict) or not isinstance(model, str) or not model or model == "<synthetic>":
                    continue
                key = msg.get("id") or obj.get("requestId") or obj.get("uuid")
                t = ts_epoch(obj.get("timestamp"))
                if not key or t is None:
                    continue
                vals = claude_usage(usage)
                cur = msgs.get(key)
                if cur is None:
                    msgs[key] = [t, model, bool(obj.get("isSidechain"))] + vals
                else:  # streamed replies are logged several times; keep the final numbers
                    cur[0] = max(cur[0], t)
                    for i, v in enumerate(vals):
                        if v > cur[3 + i]:
                            cur[3 + i] = v
                for field, src in (("session", "sessionId"), ("agent", "agentId"), ("cwd", "cwd")):
                    if meta[field] is None and isinstance(obj.get(src), str):
                        meta[field] = obj[src]
                if isinstance(obj.get("entrypoint"), str):
                    meta["entry"] = obj["entrypoint"]
                if isinstance(obj.get("version"), str):
                    meta["version"] = obj["version"]
            elif b'"type":"attachment"' in raw and (b'"session_context"' in raw or b'"credential_org"' in raw):
                obj = loads(raw)
                att = obj.get("attachment") if isinstance(obj, dict) else None
                if not isinstance(att, dict):
                    continue
                if att.get("type") == "session_context":
                    e = find_email((att.get("context") or {}).get("userEmail"))
                    if e:
                        meta["email"] = e
                elif att.get("type") == "credential_org":
                    o = att.get("organizationUuid")
                    if isinstance(o, str) and o:
                        meta["org"] = o
                if meta["session"] is None and isinstance(obj.get("sessionId"), str):
                    meta["session"] = obj["sessionId"]
    return msgs, meta


def claude_segments(path, kind_hint, root, claim, count_from=None):
    msgs, meta = parse_claude(path)
    p = Path(path)
    agent_ref = p.stem
    if kind_hint == "subagent":
        parts = p.parts
        i = len(parts) - 1 - parts[::-1].index("subagents") if "subagents" in parts else len(parts) - 2
        session = meta["session"] or parts[i - 1]
        agent_ref = "/".join(parts[i + 1:])[: -len(".jsonl")] or p.stem
    else:
        session = meta["session"] or p.stem
    groups = {}
    for key, m in msgs.items():
        side = kind_hint == "subagent" or m[2]
        groups.setdefault(side, []).append((m[0], key, m))
    project = os.path.basename(meta["cwd"].rstrip("/\\")) if meta["cwd"] else None
    segs, counted, dups = [], 0, 0
    for side, items in groups.items():
        items.sort()
        agg, first, last = {}, None, None
        for t, key, m in items:
            if not claim("c:" + key):
                dups += 1
                continue
            if count_from is not None and t < count_from:
                continue  # from before this computer's count-from time: never sent
            counted += 1
            row = agg.setdefault((m[1], int(t // 3600)), [0, 0, 0, 0, 0, 0])
            for i in range(5):
                row[i] += m[3 + i]
            row[5] += 1
            first = t if first is None else min(first, t)
            last = t if last is None else max(last, t)
        if kind_hint == "subagent":
            skey, kind, parent = session + "/" + (meta["agent"] or agent_ref), "subagent", session
        elif side:
            skey, kind, parent = session + "/sidechain", "subagent", session
        else:
            skey, kind, parent = session, "main", None
        segs.append({
            "tool": "claude_code", "session_key": skey, "segment": sha(path + ("#side" if side else "")),
            "kind": kind, "parent_key": parent, "root_key": session, "project": project,
            "client": meta["entry"], "client_version": meta["version"],
            "started_at": iso(first), "last_activity_at": iso(last), "usage": rows_out(agg),
            "_email": meta["email"], "_org": meta["org"], "_root": root, "_start": first,
        })
    return segs, counted, dups


def rows_out(agg):
    return [{"model": model, "hour": hour, "input": r[0], "cached": r[1], "cache_write": r[2],
             "output": r[3], "reasoning": r[4], "calls": r[5]} for (model, hour), r in sorted(agg.items())]


# ---------------------------------------------------------------- Codex logs

def codex_kind(source):
    if isinstance(source, dict) and "subagent" in source:
        sub = source.get("subagent")
        if isinstance(sub, dict):
            if sub.get("other") == "guardian":
                return "auto_review", None
            spawn = sub.get("thread_spawn")
            if isinstance(spawn, dict):
                return "subagent", spawn.get("parent_thread_id")
        return "subagent", None
    return "main", None


def codex_segments(path, root, claim, count_from=None):
    meta, turn_model, cur = None, {}, None
    recs, counts = [], []
    with open(path, "rb") as fh:
        for raw in fh:
            head = raw[:200]
            if b'"type":"token_usage_record"' in head:
                obj = loads(raw)
                if isinstance(obj, dict):
                    pl = obj.get("payload") or {}
                    recs.append((ts_epoch(obj.get("timestamp")), pl.get("response_id"), pl.get("turn_id"),
                                 pl.get("usage") or {}, cur))
            elif b'"type":"event_msg"' in head:
                if b'"type":"token_count"' not in raw[:300]:
                    continue
                obj = loads(raw)
                pl = (obj or {}).get("payload") or {}
                info = pl.get("info")
                if pl.get("type") == "token_count" and isinstance(info, dict):
                    counts.append((ts_epoch(obj.get("timestamp")), info.get("total_token_usage") or {},
                                   info.get("last_token_usage") or {}, cur))
            elif b'"type":"turn_context"' in head:
                obj = loads(raw)
                pl = (obj or {}).get("payload") or {}
                model = pl.get("model")
                if isinstance(model, str) and model:
                    cur = model
                    if pl.get("turn_id"):
                        turn_model[pl["turn_id"]] = model
            elif meta is None and b'"type":"session_meta"' in head:
                obj = loads(raw)
                if isinstance(obj, dict):
                    meta = obj.get("payload") or {}
    meta = meta or {}
    agg, span, counted, dups = {}, [None, None], 0, 0

    def add(t, model, u):
        row = agg.setdefault((model or "unknown", int(t // 3600)), [0, 0, 0, 0, 0, 0])
        for i, f in enumerate(CODEX_FIELDS):
            row[i] += num(u.get(f))
        row[5] += 1
        span[0] = t if span[0] is None else min(span[0], t)
        span[1] = t if span[1] is None else max(span[1], t)

    if recs:  # newer Codex: one record per model reply, with a unique response id
        for t, rid, turn, u, at_model in recs:
            if t is None:
                continue
            if rid and not claim("x:" + rid):
                dups += 1
                continue
            if count_from is not None and t < count_from:
                continue
            counted += 1
            add(t, turn_model.get(turn) or at_model, u)
    else:  # older Codex: running totals; count the increase between events
        prev = None
        for t, tot, last_u, at_model in counts:
            if t is None:
                continue
            if prev is None:
                d = last_u or tot
            else:
                d = {}
                for f in CODEX_FIELDS:
                    a, b = num(tot.get(f)), num(prev.get(f))
                    d[f] = a - b if a >= b else a
            prev = tot  # keep following the running total, also before the count-from time
            if any(num(d.get(f)) for f in CODEX_FIELDS) and (count_from is None or t >= count_from):
                counted += 1
                add(t, at_model, d)

    kind, parent = codex_kind(meta.get("source"))
    user_id, account_id = meta.get("creator_user_id"), meta.get("creator_account_id")
    account = None
    if user_id or account_id:
        k = sha("codex|%s|%s" % (user_id or "", account_id or ""))
        account = {"key": "x:" + k, "hint": "ChatGPT account #" + k[:6]}
    cwd = meta.get("cwd")
    session_key = str(meta.get("id") or Path(path).stem)
    # session_id is the main chat a sub-agent or auto-review run belongs to (its own id for a main chat)
    root = meta.get("session_id") if isinstance(meta.get("session_id"), str) and meta.get("session_id") else session_key
    started = ts_epoch(meta.get("timestamp")) or span[0]
    if count_from is not None and started is not None and started < count_from:
        started = span[0]  # like Claude Code chats: the first activity that counts
    seg = {
        "tool": "codex", "session_key": session_key, "segment": sha(path),
        "kind": kind, "parent_key": parent, "root_key": root,
        "project": os.path.basename(cwd.rstrip("/\\")) if isinstance(cwd, str) and cwd else None,
        "client": meta.get("originator"), "client_version": meta.get("cli_version"),
        "started_at": iso(started), "last_activity_at": iso(span[1]),
        "account": account, "usage": rows_out(agg),
    }
    return [seg], counted, dups


# ---------------------------------------------------------------- scanning and upload

def acquire_lock():
    """One scan at a time (the 5-minute job and the Claude Code hooks can overlap)."""
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    fh = open(LOCK_PATH, "a+")
    try:
        if fcntl is not None:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        elif msvcrt is not None:
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        fh.close()
        return None
    return fh


def parse_since(value):
    if not value or value == "all":
        return None
    units = {"h": 3600, "d": 86400, "w": 604800}
    if value[-1] in units and value[:-1].isdigit():
        return time.time() - int(value[:-1]) * units[value[-1]]
    try:
        return calendar.timegm(time.strptime(value[:10], "%Y-%m-%d"))
    except ValueError:
        raise SystemExit("--since must look like 30d, 12h, 2w, 2026-09-01 or all")


def parse_count_from(value, now=None):
    """'now', '12h' / '3d' / '1w' ago, or a date or time on this computer's clock
    ('2026-12-04', '2026-12-04 09:30') -> epoch seconds."""
    now = time.time() if now is None else now
    raw = (value or "").strip()
    units = {"h": 3600, "d": 86400, "w": 604800}
    if raw.lower() == "now":
        t = now
    elif len(raw) > 1 and raw[-1].lower() in units and raw[:-1].isdigit():
        t = now - int(raw[:-1]) * units[raw[-1].lower()]
    else:
        t = None
        for pattern in ("%Y-%m-%d", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M"):
            try:
                t = time.mktime(time.strptime(raw, pattern))
                break
            except (ValueError, OverflowError):
                continue
        if t is None:
            raise SystemExit('The count-from time must look like now, 12h, 3d, 2026-12-04 or "2026-12-04 09:30".')
    if t > now + 60:
        raise SystemExit("The count-from time can't be in the future.")
    return int(t)


def local_time(t):
    """Epoch seconds -> '2026-12-04 09:30 CET' on this computer's clock."""
    return time.strftime("%Y-%m-%d %H:%M %Z", time.localtime(t)).strip()


def prepare(db, batch):
    """Resolve accounts and drop local-only fields; keep segments that carry data."""
    for seg in batch:
        if seg["tool"] == "claude_code" and seg.get("_email") and seg.get("_org"):
            learn_org(db, seg["_org"], seg["_email"])
    out = []
    for seg in batch:
        if seg["tool"] == "claude_code":
            seg["account"] = resolve_claude_account(db, seg.get("_email"), seg.get("_org"),
                                                    seg.get("_root"), seg.get("_start"))
        had = seg.get("_had")
        for k in [k for k in seg if k.startswith("_")]:
            del seg[k]
        if seg["usage"] or had:  # an empty segment that was sent before clears its old rows
            out.append(seg)
    return out


def background_loaded():
    """Is the 5-minute background job set up? None where it can't be told."""
    try:
        if IS_MAC:
            return launchd_loaded()
        if IS_WINDOWS:
            return windows_task_present()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def heartbeat(cfg, trigger, result):
    """Tell the server this tracker is alive, even when there is nothing new to upload."""
    try:
        http_post(cfg["server"], "/api/v1/heartbeat", {
            "tracker_version": VERSION, "hostname": hostname(), "trigger": trigger,
            "hooks": hooks_installed(CLAUDE_SETTINGS), "background": background_loaded(),
            "result": (result or "")[:200]}, token=cfg["token"], timeout=15)
    except ApiError as e:
        log("Heartbeat failed: %s" % e, quiet=True)


def scan(cfg, since=None, dry_run=False, quiet=False, trigger="manual", full=False):
    lock = acquire_lock()
    if lock is None:
        log("Another scan is already running; skipped.", quiet)
        return 0
    started = time.time()
    result, failed = "dry run", False
    db = open_state()
    try:
        record_claude_accounts(db, claude_roots())
        db.commit()
        resend = kv_get(db, "force_full")  # set by update, install and count-from: re-send all once
        full = full or resend not in (None, "", "0")
        cutoff = ts_epoch(cfg.get("count_from"))  # usage from before this never leaves the computer
        known = {r[0]: r[1:] for r in db.execute("SELECT path, id, size, mtime_ns, sent FROM files")}
        todo = []
        for tool, hint, path, root in list_log_files():
            try:
                st = os.stat(path)
            except OSError:
                continue
            prev = known.get(path)
            if not full and prev and prev[1] == st.st_size and prev[2] == st.st_mtime_ns:
                continue
            if prev is None and since and st.st_mtime < since:
                continue
            if prev is None and cutoff and st.st_mtime < cutoff - 3600:
                continue  # last written well before the count-from time, so nothing in it counts
            todo.append((st.st_mtime_ns, path, tool, hint, root, st.st_size, prev))
        todo.sort()

        stats = {"files": 0, "counted": 0, "dups": 0, "segments": 0, "by_model": {}}
        claim = Claimer(db)
        batch, files = [], []

        def flush():
            payload = prepare(db, batch)
            if payload and not dry_run:
                http_post(cfg["server"], "/api/v1/ingest",
                          {"tracker_version": VERSION, "hostname": hostname(), "segments": payload},
                          token=cfg["token"], timeout=120)
            for fid, size, mtime_ns, sent_any in files:
                db.execute("UPDATE files SET size = ?, mtime_ns = ?, sent = MAX(sent, ?) WHERE id = ?",
                           (size, mtime_ns, 1 if sent_any else 0, fid))
            if not dry_run:
                db.commit()
            stats["segments"] += len(payload)
            for seg in payload:
                for r in seg["usage"]:
                    k = (seg["tool"], r["model"])
                    acc = stats["by_model"].setdefault(k, [0, 0])
                    acc[0] += r["input"]
                    acc[1] += r["output"]
            batch.clear()
            files.clear()

        for _mtime, path, tool, hint, root, size, prev in todo:
            if prev:
                fid = prev[0]
            else:
                fid = db.execute("INSERT INTO files (path) VALUES (?)", (path,)).lastrowid
            claim.file_id = fid
            try:
                if tool == "claude_code":
                    segs, counted, dups = claude_segments(path, hint, root, claim, cutoff)
                else:
                    segs, counted, dups = codex_segments(path, root, claim, cutoff)
            except OSError as e:
                log("Could not read a log file (%s); will retry." % e.strerror, quiet)
                continue
            for s in segs:
                s["_had"] = bool(prev and prev[3])
            stats["files"] += 1
            stats["counted"] += counted
            stats["dups"] += dups
            batch.extend(segs)
            files.append((fid, size, _mtime, any(s["usage"] for s in segs)))
            if len(batch) >= BATCH_SEGMENTS:
                flush()
        flush()
        if dry_run:
            db.rollback()
        else:
            result = "ok: %d files, %d replies" % (stats["files"], stats["counted"])
            kv_set(db, "last_scan", iso(time.time()))
            kv_set(db, "last_result", result)
            if kv_get(db, "force_full") == resend:  # a request made while this scan ran waits for the next one
                kv_set(db, "force_full", "0")
            db.commit()
    except ApiError as e:
        db.rollback()
        result, failed = "upload failed: %s" % e, True
        try:
            kv_set(db, "last_result", result)
            db.commit()
        except sqlite3.Error:
            pass
        log("Upload failed (%s). Nothing was lost; it will retry on the next run." % e, quiet)
    finally:
        db.close()
        lock.close()

    if not dry_run and cfg.get("token"):
        heartbeat(cfg, trigger, result)
    if failed:
        return 1
    took = time.time() - started
    lines = ["%s %d log files in %.1fs: %d replies counted, %d duplicate copies skipped, %d sessions %s."
             % ("Read" if dry_run else "Scanned", stats["files"], took, stats["counted"], stats["dups"],
                stats["segments"], "found (dry run, nothing sent)" if dry_run else "uploaded")]
    for (tool, model), (i, o) in sorted(stats["by_model"].items(), key=lambda kv: -(kv[1][0] + kv[1][1]))[:12]:
        lines.append("  %-12s %-28s %8s in  %8s out" % (tool, model, fmt(i), fmt(o)))
    log("\n".join(lines), quiet)
    return 0


def ping(cfg, session_id, cwd, transcript):
    root = Path(transcript).parents[1] if transcript else HOME / ".claude" / "projects"
    acct = read_claude_account(claude_account_file(root))
    body = {"tool": "claude_code", "session_key": session_id,
            "project": os.path.basename(cwd.rstrip("/\\")) if cwd else None,
            "account": claude_account_ref(acct["email"], acct["org"], acct["org_name"]) if acct else None}
    http_post(cfg["server"], "/api/v1/ping", body, token=cfg["token"], timeout=15)


# ---------------------------------------------------------------- install / hooks / launchd

def write_json_atomic(path, data):
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o644
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp-teamtally")
    with open(tmp, "w") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def _strip_ours(groups):
    kept = []
    for g in groups if isinstance(groups, list) else []:
        if not isinstance(g, dict) or not isinstance(g.get("hooks"), list):
            kept.append(g)
            continue
        hs = [h for h in g["hooks"] if not (isinstance(h, dict) and HOOK_MARK in str(h.get("command", "")))]
        if hs:
            kept.append(dict(g, hooks=hs))
    return kept


def hook_command(python, script, windows=IS_WINDOWS):
    """Forward slashes keep Windows paths working in both cmd.exe and Git Bash."""
    if windows:
        python, script = str(python).replace("\\", "/"), str(script).replace("\\", "/")
    return '"%s" "%s" hook' % (python, script)


def background_python():
    """pythonw.exe on Windows, so background runs never flash a console window."""
    if IS_WINDOWS:
        w = Path(sys.executable).with_name("pythonw.exe")
        if w.exists():
            return str(w)
    return sys.executable


def add_claude_hooks(settings, script, python):
    data = {}
    if settings.exists():
        text = settings.read_text()
        data = json.loads(text) if text.strip() else {}
        if not isinstance(data, dict):
            raise ValueError("settings.json is not a JSON object")
        backup = settings.with_name(settings.name + ".bak-teamtally")
        if not backup.exists():
            shutil.copy2(settings, backup)
    hooks = data.get("hooks") if isinstance(data.get("hooks"), dict) else {}
    cmd = hook_command(python, script)
    for event in ("SessionStart", "Stop"):
        hooks[event] = _strip_ours(hooks.get(event)) + [
            {"hooks": [{"type": "command", "command": cmd, "timeout": 10}]}]
    data["hooks"] = hooks
    write_json_atomic(settings, data)


def remove_claude_hooks(settings):
    if not settings.exists():
        return False
    data = json.loads(settings.read_text() or "{}")
    hooks = data.get("hooks") if isinstance(data, dict) else None
    if not isinstance(hooks, dict):
        return False
    changed = False
    for event in list(hooks):
        kept = _strip_ours(hooks[event])
        if kept != hooks[event]:
            changed = True
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
    if not hooks:
        del data["hooks"]
    if changed:
        write_json_atomic(settings, data)
    return changed


def hooks_installed(settings):
    try:
        return HOOK_MARK in json.dumps(json.loads(settings.read_text()).get("hooks", {}))
    except (OSError, ValueError, AttributeError):
        return False


def plist_dict(python, script):
    return {"Label": LABEL, "ProgramArguments": [python, str(script), "scan", "--quiet", "--trigger", "schedule"],
            "StartInterval": SCAN_INTERVAL, "RunAtLoad": True, "ProcessType": "Background",
            "LowPriorityIO": True, "Nice": 10,
            "StandardOutPath": str(LOG_PATH), "StandardErrorPath": str(LOG_PATH)}


def install_launchd(python, script):
    PLIST_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(PLIST_PATH, "wb") as fh:
        plistlib.dump(plist_dict(python, script), fh)
    domain = "gui/%d" % os.getuid()
    subprocess.run(["launchctl", "bootout", domain, str(PLIST_PATH)], capture_output=True)
    for _ in range(3):
        r = subprocess.run(["launchctl", "bootstrap", domain, str(PLIST_PATH)], capture_output=True, text=True)
        if r.returncode == 0:
            return True, ""
        time.sleep(1)
    return False, r.stderr.strip()


def launchd_loaded():
    r = subprocess.run(["launchctl", "print", "gui/%d/%s" % (os.getuid(), LABEL)], capture_output=True)
    return r.returncode == 0


def windows_task_xml(python, script, user, start=None):
    """Task Scheduler job: every 5 minutes and at sign-in, hidden, one copy at a time, survives restarts."""
    start = start or time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() + 60))
    args = '"%s" scan --quiet --trigger schedule' % script
    return (
        '<?xml version="1.0" encoding="UTF-16"?>\n'
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n'
        '  <RegistrationInfo><Description>Sends Claude Code and Codex token usage to your team\'s Teamtally '
        'dashboard.</Description></RegistrationInfo>\n'
        '  <Triggers>\n'
        '    <LogonTrigger><Enabled>true</Enabled><UserId>%(user)s</UserId></LogonTrigger>\n'
        '    <TimeTrigger><Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd>'
        '</Repetition><StartBoundary>%(start)s</StartBoundary><Enabled>true</Enabled></TimeTrigger>\n'
        '  </Triggers>\n'
        '  <Principals><Principal id="Author"><UserId>%(user)s</UserId><LogonType>InteractiveToken</LogonType>'
        '<RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\n'
        '  <Settings>\n'
        '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n'
        '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n'
        '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n'
        '    <StartWhenAvailable>true</StartWhenAvailable>\n'
        '    <Hidden>true</Hidden>\n'
        '    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>\n'
        '    <Priority>7</Priority>\n'
        '  </Settings>\n'
        '  <Actions Context="Author"><Exec><Command>%(python)s</Command><Arguments>%(args)s</Arguments>'
        '</Exec></Actions>\n'
        '</Task>\n'
    ) % {"user": xml_escape(user), "start": start, "python": xml_escape(str(python)), "args": xml_escape(args)}


def windows_task_present():
    return subprocess.run(["schtasks", "/Query", "/TN", TASK_NAME], capture_output=True).returncode == 0


def install_windows_task(python, script):
    user = getpass.getuser()
    if os.environ.get("USERDOMAIN"):
        user = os.environ["USERDOMAIN"] + "\\" + user
    path = BASE / "task.xml"
    BASE.mkdir(parents=True, exist_ok=True)
    path.write_bytes(windows_task_xml(python, script, user).encode("utf-16"))
    r = subprocess.run(["schtasks", "/Create", "/F", "/TN", TASK_NAME, "/XML", str(path)],
                       capture_output=True, text=True, errors="replace")
    return r.returncode == 0, (r.stderr or r.stdout or "").strip()


def cron_line(python, script):
    """The crontab line for systems without a built-in background job (Linux)."""
    return '*/5 * * * * "%s" "%s" scan --quiet --trigger schedule' % (python, script)


def install_background(python, script):
    if IS_MAC:
        return install_launchd(python, script)
    if IS_WINDOWS:
        return install_windows_task(python, script)
    return False, "not set up automatically on this system"


def background_installed():
    if IS_MAC:
        return PLIST_PATH.exists()
    if IS_WINDOWS:
        return windows_task_present()
    return False


def uninstall_background():
    if IS_MAC and PLIST_PATH.exists():
        subprocess.run(["launchctl", "bootout", "gui/%d" % os.getuid(), str(PLIST_PATH)], capture_output=True)
        PLIST_PATH.unlink()
        return True
    if IS_WINDOWS and windows_task_present():
        subprocess.run(["schtasks", "/Delete", "/F", "/TN", TASK_NAME], capture_output=True)
        return True
    return False


def spawn_bg(args):
    script = SCRIPT_PATH if SCRIPT_PATH.exists() else Path(__file__).resolve()
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    out = open(LOG_PATH, "a")
    # Detach so Claude Code never waits on us; on Windows also keep it windowless.
    extra = {"creationflags": 0x00000008 | 0x00000200} if IS_WINDOWS else {"start_new_session": True}
    subprocess.Popen([background_python(), str(script)] + list(args), stdin=subprocess.DEVNULL,
                     stdout=out, stderr=out, close_fds=True, **extra)


def ask(prompt):
    if not sys.stdin.isatty():
        raise SystemExit("Missing %s (pass it as an option when not running interactively)." % prompt.strip(": "))
    value = ""
    while not value:
        value = input(prompt).strip()
    return value


def pick_team(server, join_code):
    try:
        teams = http_post(server, "/api/v1/join/teams", {"code": join_code}).get("teams", [])
    except ApiError:
        teams = []
    if not teams or not sys.stdin.isatty():
        return ask("Your team: ")
    print("Which team are you in?")
    for i, t in enumerate(teams, 1):
        print("  %d) %s" % (i, t))
    print("  %d) Other (type a new team name)" % (len(teams) + 1))
    while True:
        choice = input("Number: ").strip()
        if choice.isdigit() and 1 <= int(choice) <= len(teams):
            return teams[int(choice) - 1]
        if choice.isdigit() and int(choice) == len(teams) + 1:
            return ask("New team name: ")


def copy_self(server):
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    src = Path(__file__).resolve() if "__file__" in globals() else None
    if src and src.is_file():
        if src != SCRIPT_PATH.resolve():
            shutil.copyfile(src, SCRIPT_PATH)
    else:
        with urllib.request.urlopen(server.rstrip("/") + "/tracker.py", timeout=60) as r:
            SCRIPT_PATH.write_bytes(r.read())
    os.chmod(SCRIPT_PATH, 0o700)


def cmd_install(a):
    server = a.server.rstrip("/")
    # Check the count-from time before using the one-time install code; keep one set earlier.
    kept = None if a.count_from else (load_config() or {}).get("count_from")
    count_from = iso(parse_count_from(a.count_from)) if a.count_from else kept
    who = {"hostname": hostname(), "os_user": getpass.getuser(), "tracker_version": VERSION}
    if a.code:
        resp = http_post(server, "/api/v1/install", dict(who, code=a.code.strip()))
    else:
        join_code = a.join_code or ask("Team join code: ")
        name = a.name or ask("Your name: ")
        team = a.team or pick_team(server, join_code)
        resp = http_post(server, "/api/v1/enroll", dict(who, join_code=join_code, name=name, team=team))
    person = resp.get("person") or {}
    cfg = {"server": server, "token": resp["token"], "person": person.get("name"),
           "team": person.get("team"), "installed_at": iso(time.time()), "backfill": a.since}
    if count_from:
        cfg["count_from"] = count_from
    save_config(cfg)
    notes = []
    try:
        request_full_resend()  # joining (again) sends this computer's usage in full, from count_from if set
    except sqlite3.Error:
        notes.append("A scan was busy, so earlier usage isn't re-sent yet: run the update command later.")
    copy_self(server)
    if count_from:
        when = local_time(ts_epoch(count_from))
        notes.append("Still counting usage from %s, as set before (count-from off sends everything)." % when
                     if kept else "Counting usage from %s. Usage from before then stays on this computer." % when)
    if not a.no_hooks:
        try:
            add_claude_hooks(CLAUDE_SETTINGS, SCRIPT_PATH, background_python())
            notes.append("Claude Code hooks added (tracking starts with every new session).")
        except (OSError, ValueError) as e:
            notes.append("Could not add Claude Code hooks (%s); the 5-minute scan still covers everything." % e)
    if not a.no_launchd:
        ok, err = install_background(background_python(), SCRIPT_PATH)
        if ok or IS_MAC or IS_WINDOWS:
            notes.append("Background scan every 5 minutes, also after restarts: %s." % ("on" if ok else "FAILED (%s)" % err))
        else:
            notes.append("To send usage every 5 minutes, add this line with crontab -e:\n      "
                         + cron_line(background_python(), SCRIPT_PATH))
    if not a.no_scan:
        spawn_bg(["scan", "--quiet"])
        notes.append("First scan started in the background%s." % ("" if count_from else " (backfill: %s)" % a.since))
    print("Set up for %s%s." % (person.get("name", "?"), " (%s)" % person["team"] if person.get("team") else ""))
    for n in notes:
        print("  - " + n)
    print('Check any time with: %s "%s" status' % ("py -3" if IS_WINDOWS else "python3", SCRIPT_PATH))
    return 0


def cmd_scan(a):
    cfg = load_config()
    if not cfg and not a.dry_run:
        print("Not set up yet: run the install command from your team's join page first.")
        return 1
    since = parse_since(a.since) if a.since else parse_since((cfg or {}).get("backfill", "all"))
    return scan(cfg or {}, since=since, dry_run=a.dry_run, quiet=a.quiet, trigger=a.trigger, full=a.full)


def cmd_status(_a):
    cfg = load_config()
    if not cfg:
        print("Not set up on this computer.")
        return 1
    print("Server:        %s" % cfg.get("server"))
    print("Person:        %s%s" % (cfg.get("person"), " (%s)" % cfg["team"] if cfg.get("team") else ""))
    cutoff = ts_epoch(cfg.get("count_from"))
    print("Counting from: %s" % (local_time(cutoff) + " (earlier usage is not sent)" if cutoff
                                 else "all usage, including the past"))
    if STATE_PATH.exists():
        db = open_state()
        print("Last scan:     %s" % (kv_get(db, "last_scan") or "never"))
        print("Last result:   %s" % (kv_get(db, "last_result") or "-"))
        print("Log files:     %d tracked" % db.execute("SELECT COUNT(*) FROM files").fetchone()[0])
        db.close()
    print("Claude hooks:  %s" % ("installed" if hooks_installed(CLAUDE_SETTINGS) else "not installed"))
    print("Background:    %s" % ("runs every 5 minutes" if background_loaded() else "not set up"))
    return 0


def cmd_count_from(a):
    """Send only usage from a given time on ('off' sends everything again), then re-send once to match."""
    cfg = load_config()
    if not cfg:
        print("Not set up on this computer yet: run the install command from your team's join page first.")
        return 1
    if a.when.strip().lower() in ("off", "all", "none"):
        cfg.pop("count_from", None)
        msg = "Counting all usage again, including earlier usage."
    else:
        cfg["count_from"] = iso(parse_count_from(a.when))
        msg = "Counting usage from %s. Usage from before then is not sent." % local_time(ts_epoch(cfg["count_from"]))
    save_config(cfg)
    print(msg)
    try:
        request_full_resend()  # re-send once, so the dashboard drops (or gets back) the earlier usage
    except sqlite3.Error:
        print("The tracker is busy uploading. Run the same command again in a minute so the dashboard catches up.")
        return 1
    spawn_bg(["scan", "--quiet"])
    print("The dashboard catches up in the background within a few minutes.")
    return 0


def cmd_uninstall(a):
    try:
        if remove_claude_hooks(CLAUDE_SETTINGS):
            print("Removed Claude Code hooks.")
    except (OSError, ValueError) as e:
        print("Could not edit %s (%s); remove the teamtally hooks by hand." % (CLAUDE_SETTINGS, e))
    if uninstall_background():
        print("Stopped the background scan.")
    if a.purge and BASE.exists():
        shutil.rmtree(BASE)
        print("Deleted %s." % BASE)
    return 0


def cmd_update(_a):
    """Download the latest tracker from your team's server (the hooks and background job keep working)."""
    cfg = load_config()
    if not cfg:
        print("Not set up on this computer.")
        return 1
    with urllib.request.urlopen(cfg["server"].rstrip("/") + "/tracker.py", timeout=60) as r:
        code = r.read()
    if not code.startswith(b"#!/usr/bin/env python3") or b"VERSION = " not in code:
        print("The server did not return a tracker script; nothing changed.")
        return 1
    write_private(SCRIPT_PATH, code, mode=0o700)
    new_version = code.split(b'VERSION = "', 1)[1].split(b'"', 1)[0].decode("ascii", "replace")
    print("Tracker updated to %s." % new_version)
    # Let the new version refresh the background job and hooks in its own format.
    subprocess.run([sys.executable, str(SCRIPT_PATH), "_post_update"])
    return 0


def cmd_post_update(_a):
    """Runs from a freshly downloaded tracker: refresh the background job and hooks, re-send history once."""
    notes = []
    request_full_resend()  # first, so the scan the refreshed job starts right away re-sends all
    if background_installed():
        ok, err = install_background(background_python(), SCRIPT_PATH)
        notes.append("background job refreshed" if ok else "background job refresh failed (%s)" % err)
    if hooks_installed(CLAUDE_SETTINGS):
        try:
            add_claude_hooks(CLAUDE_SETTINGS, SCRIPT_PATH, background_python())
            notes.append("Claude Code hooks refreshed")
        except (OSError, ValueError) as e:
            notes.append("could not refresh Claude Code hooks (%s)" % e)
    notes.append("your history is re-sent once in the background so the dashboard gets the new details")
    print("  - " + "\n  - ".join(notes))
    return 0


def cmd_hook(_a):
    """Runs inside Claude Code: must be instant, print nothing and never fail."""
    try:
        raw = "" if sys.stdin is None or sys.stdin.isatty() else sys.stdin.read()
        ev = loads(raw) or {}
        if load_config():
            args = ["_bg", "--event", str(ev.get("hook_event_name") or "")]
            for flag, key in (("--session", "session_id"), ("--cwd", "cwd"), ("--transcript", "transcript_path")):
                if ev.get(key):
                    args += [flag, str(ev[key])]
            spawn_bg(args)
    except Exception:
        pass
    return 0


def cmd_bg(a):
    cfg = load_config()
    if not cfg:
        return 0
    if a.event == "SessionStart" and a.session:
        try:
            ping(cfg, a.session, a.cwd, a.transcript)
        except Exception as e:
            log("Session-start ping failed: %s" % e, quiet=True)
    try:
        scan(cfg, since=parse_since(cfg.get("backfill", "all")), quiet=True, trigger="hook")
    except Exception as e:
        log("Scan failed: %s" % e, quiet=True)
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="tracker.py",
                                description="Report Claude Code and Codex token usage to your team dashboard.")
    sub = p.add_subparsers(dest="cmd")
    i = sub.add_parser("install", help="one-time setup on this computer")
    i.add_argument("--server", required=True, help="your team's Teamtally server URL")
    i.add_argument("--code", help="one-time install code from the join page")
    i.add_argument("--join-code", help="team join code (instead of --code)")
    i.add_argument("--name", help="your name (asked if missing)")
    i.add_argument("--team", help="your team (asked if missing)")
    i.add_argument("--since", default="all", help="how much history to send on first run: all, 90d, ...")
    i.add_argument("--count-from", help="send only usage from this time on: now, 12h, 3d, 2026-12-04, ...")
    i.add_argument("--no-hooks", action="store_true", help="don't add Claude Code hooks")
    i.add_argument("--no-launchd", action="store_true", help="don't install the 5-minute background job")
    i.add_argument("--no-scan", action="store_true", help="don't start the first scan")
    s = sub.add_parser("scan", help="read new log data and upload it")
    s.add_argument("--since", help="only read log files changed since: 30d, 12h, 2026-09-01 or all")
    s.add_argument("--dry-run", action="store_true", help="count usage without sending anything")
    s.add_argument("--quiet", action="store_true")
    s.add_argument("--full", action="store_true", help="re-send every log file, not just changed ones")
    s.add_argument("--trigger", choices=("schedule", "hook", "manual"), default="manual", help=argparse.SUPPRESS)
    sub.add_parser("status", help="show setup and last run")
    c = sub.add_parser("count-from", help="send only usage from a given time on (or 'off' to send it all)")
    c.add_argument("when", help="now, 12h, 3d, 2026-12-04, \"2026-12-04 09:30\" (this computer's clock), or off")
    sub.add_parser("update", help="download the latest tracker from your team's server")
    u = sub.add_parser("uninstall", help="remove hooks and the background job")
    u.add_argument("--purge", action="store_true", help="also delete local settings and state")
    sub.add_parser("hook", help=argparse.SUPPRESS)
    sub.add_parser("_post_update", help=argparse.SUPPRESS)
    b = sub.add_parser("_bg", help=argparse.SUPPRESS)
    for flag in ("--event", "--session", "--cwd", "--transcript"):
        b.add_argument(flag)
    a = p.parse_args(argv)
    handlers = {"install": cmd_install, "scan": cmd_scan, "status": cmd_status, "count-from": cmd_count_from,
                "update": cmd_update, "uninstall": cmd_uninstall, "hook": cmd_hook, "_bg": cmd_bg,
                "_post_update": cmd_post_update}
    if a.cmd not in handlers:
        p.print_help()
        return 1
    try:
        return handlers[a.cmd](a)
    except ApiError as e:
        if a.cmd in ("hook", "_bg"):
            return 0
        print("Server error: %s" % e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
