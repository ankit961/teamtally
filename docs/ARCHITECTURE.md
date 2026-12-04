# Architecture

How Teamtally works inside: the tracker on each computer, the server, the data model, the counting
rules, and the security model. For setup and commands see the [README](../README.md); for endpoints see
[API.md](API.md); for running it see [OPERATIONS.md](OPERATIONS.md).

## Goals and constraints

- **Cover how teams really work.** Claude Code and Codex are often used through their desktop apps and IDE
  extensions, not only the CLIs, and on personal plans (ChatGPT Plus, Claude Pro or Max). Those plans have no
  admin usage API, so usage has to come from each computer.
- **Numbers only.** Prompts, replies, code, file paths and credentials never leave the computer.
- **No setup friction.** Joining is one pasted command. The tracker uses only the Python standard library and
  the server uses no npm packages, so there is nothing to install or keep patched besides Python and Node.
- **Count exactly once.** Both apps copy the same reply into several log files. The totals must match the
  logs, with no double counting and nothing missed (sub-agents are often most of the usage).
- **Know when tracking stops.** A computer that stops reporting must be visible.

## The big picture

```
 TEAMMATE'S COMPUTER (Mac or Windows)                         SERVER                       PEOPLE
┌─────────────────────────────────────────────┐        ┌──────────────────────────────┐
│ Claude Code logs   ~/.claude*/projects/...  │        │ nginx (HTTPS, Let's Encrypt) │
│ Codex logs         ~/.codex*/sessions/...   │        │            │                 │
│            │ read-only                      │        │            ▼                 │
│            ▼                                │ HTTPS  │ Node server (app.js)         │      ┌─────────────┐
│ tracker.py ── scan ── upload segments ──────┼───────▶│  /api/v1/ingest, heartbeat,  │◀────▶│ dashboard   │
│     ▲   ▲                                   │ device │  ping (device token)         │      │ (browser)   │
│     │   └── Claude Code hooks: session      │ token  │  /api/v1/stats, people, ...  │      └─────────────┘
│     │       start/stop (instant, detached)  │        │  (dashboard sign-in)         │
│     └────── background job every 5 minutes  │        │            │                 │      ┌─────────────┐
│             (LaunchAgent / Task Scheduler)  │        │            ▼                 │─────▶│ Slack       │
│ ~/.teamtally: config, state.db, log         │        │ SQLite (db.js, WAL)          │ daily│ webhook     │
└─────────────────────────────────────────────┘        └──────────────────────────────┘      └─────────────┘
```

1. A teammate opens the invite link, gives their name and team, and pastes the install command it shows.
2. The tracker exchanges the one-time install code for a device token, adds two Claude Code hooks, sets up a
   5-minute background job and sends the computer's usage history.
3. From then on it runs when a Claude Code chat starts or stops and every 5 minutes. Each run uploads what
   changed and sends a heartbeat, even when nothing changed.
4. The server stores usage per chat, log file, model and hour. The dashboard and the daily Slack summary
   read from there.

## The tracker

One file, [`tracker/tracker.py`](../tracker/tracker.py), Python 3.9+ and the standard
library only. The server hands out the current copy at `/tracker.py`, which is how teammates install and update it.

### Files on each computer

| Path | What it holds |
|---|---|
| `~/.teamtally/tracker.py` | The installed tracker. Hooks and the background job run this copy |
| `~/.teamtally/config.json` | Server address, device token, person and team, count-from time (file mode 600) |
| `~/.teamtally/state.db` | SQLite: which log files were read (size, mtime, sent), which file owns each reply, the signed-in Claude account timeline, settings |
| `~/.teamtally/tracker.log` | One line per problem (failed upload, failed heartbeat) |
| `~/.teamtally/scan.lock` | Makes sure only one scan runs at a time |
| `~/.claude/settings.json` | Gets two hooks (`SessionStart`, `Stop`). A backup is saved once as `settings.json.bak-teamtally` |
| `~/Library/LaunchAgents/com.teamtally.scan.plist` | Mac background job: at sign-in and every 300 seconds |
| Task Scheduler: **Teamtally tracker** | Windows background job: at sign-in and every 5 minutes, hidden, via `pythonw` |
| your `crontab` | Linux: no job is set up automatically; `install` prints a line to add that runs `scan --quiet --trigger schedule` every 5 minutes |

On Windows the folder is `%USERPROFILE%\.teamtally`. For tests and trials, `TEAMTALLY_HOME` moves the
tracker's folder, and `TEAMTALLY_CLAUDE_DIRS` / `TEAMTALLY_CODEX_DIRS` replace the log folders it reads.

### Where the logs are

| App | Folders read | Files |
|---|---|---|
| Claude Code (desktop app, IDE extensions, CLI) | `~/.claude*/projects` (so `~/.claude-work` too), plus `CLAUDE_CONFIG_DIR` | `<project>/<session>.jsonl`, sub-agents in `<session>/subagents/*.jsonl`, workflow agents further down in `<session>/subagents/workflows/wf_*/…` |
| Codex (desktop app, IDE extensions, CLI) | `~/.codex*/sessions` and `archived_sessions`, plus `CODEX_HOME` | `*.jsonl` (the `rollout-…` files) at any depth |

### When it runs

- **Claude Code hooks.** `SessionStart` and `Stop` run `tracker.py hook`, which starts a detached background
  process and returns at once, so Claude Code never waits. On `SessionStart` that process first sends a
  **ping** (`/api/v1/ping`), so the chat shows as live right away. Then it scans.
- **Background job,** every 5 minutes and at sign-in, starts again by itself after a restart (on Linux, the
  crontab line you add). This is what covers Codex, and Claude Code chats between their start and stop.
- **By hand:** `scan`, `status`, `update`, `count-from`, `uninstall`.

Every run that isn't a dry run ends with a **heartbeat**: how it was started (`schedule`, `hook` or `manual`),
whether the hooks and the background job are in place, the result, the tracker version and the computer name.

### What a scan does

1. Takes the lock, or quits if another scan is running.
2. Notes which Claude account is signed in right now, for each Claude config folder (see *Accounts*).
3. Lists every log file and skips those whose size and modification time haven't changed since the last
   successful upload. Files it has never seen are skipped if they are older than `--since` (when set) or were
   last written over an hour before the computer's count-from time.
4. Parses each changed file into **segments**: one per log file (a Claude file whose main chat also logged
   "sidechain" replies gives two). Each segment carries its usage as rows per model and UTC hour.
5. Uploads segments in batches of 250 to `/api/v1/ingest`. After each accepted batch it commits the files'
   new sizes and times locally. If an upload fails, the local changes roll back, so the next run retries the
   same data.
6. Sends the heartbeat.

A changed file is always re-parsed and re-sent **whole**: the server replaces that segment's rows, so a
re-send can't double count. After `update`, `install` (including joining again) or `count-from`, the tracker
sets a flag that makes the next scan re-read every file once.

### Counting rules

**Claude Code.** Each assistant line with `message.usage` and a model (not `<synthetic>`) is a reply, keyed by
`message.id` (or the request ID). A streamed reply is logged several times; the tracker keeps the largest value
of each field and the latest time.

| Stored field | From Claude Code's `message.usage` |
|---|---|
| `input` | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` |
| `cached` | `cache_read_input_tokens` |
| `cache_write` | `cache_creation_input_tokens` |
| `output` | `output_tokens` (includes thinking) |
| `reasoning` | `output_tokens_details.thinking_tokens`, at most `output` |

If a reply logged several iterations and their sum is larger, the sum is used.

**Codex.** Newer logs have a `token_usage_record` per model reply, keyed by `response_id`, with the model taken
from that turn's `turn_context`. Older logs only have `token_count` events with running totals; the tracker
counts the increase between events. A running total carried over from an earlier file is never recounted: the
first event in a file uses that event's own last-reply usage.

| Stored field | From Codex |
|---|---|
| `input` | `input_tokens` (includes cached) |
| `cached` | `cached_input_tokens` |
| `cache_write` | `cache_write_input_tokens` |
| `output` | `output_tokens` (includes reasoning) |
| `reasoning` | `reasoning_output_tokens` |

**Each reply counts once.** The first log file that contains a reply ID owns it, recorded in `state.db`
(`seen`: a 63-bit hash of the reply key and the owning file). Copies in other files (resumed chats, sub-agent
copies, archived Codex sessions) are skipped. The owner stays the same when its file is re-sent.

**Chats.** Every segment names its session and the main chat it belongs to (`root_key`):

| Session type | Claude Code | Codex |
|---|---|---|
| `main` | the session's `sessionId` | `session_meta.id` |
| `subagent` | a `subagents/` file or sidechain replies; root is the parent `sessionId` | `source.subagent.thread_spawn`; root is `session_meta.session_id` |
| `auto_review` | n/a | `source.subagent.other == "guardian"`; root is `session_meta.session_id` |

The dashboard rolls sub-agents and auto-review runs into their main chat.

**Totals.** Total tokens = input + output. Fresh input = input − cached.

### Accounts

Accounts let one person's usage be followed across computers, and several people's usage be told apart on a
shared computer.

- **Codex:** each session logs `creator_user_id` and `creator_account_id`. Key: `x:` + a SHA-256 hash; hint:
  `ChatGPT account #` + 6 characters.
- **Claude Code,** in this order:
  1. the email in the session's own `session_context`;
  2. the email last seen with the session's organization (`credential_org`), unless that organization was seen
     with several emails;
  3. the account that was signed in when the session started, from a timeline the tracker keeps by reading
     `oauthAccount` in `.claude.json` on every scan (ignored if its organization doesn't match the session's);
  4. otherwise the organization alone if it is known, else "Unknown account" (older sessions), never a guess.

  Key: `e:` + a SHA-256 hash of the email (or `o:` + a hash of the organization); hint: a masked email such as
  `as•••@example.com`. The raw email never leaves the computer.

In Team setup an account can be given a label and assigned to a person. Usage then counts for that person,
whichever computer it came from.

### Count-from time

`install --count-from WHEN` or `count-from WHEN` (`now`, `12h`, `3d`, `2026-12-04`, `"2026-12-04 09:30"`, on the
computer's own clock) saves an absolute time in `config.json`. From then on:

- replies from before that time are left out of every segment, after the duplicate check, so which file owns a
  reply doesn't depend on the setting;
- for older Codex logs the running total is still followed, so the first counted increase is only what came
  after the cutoff;
- a chat's start time is its first counted activity;
- log files last written more than an hour before the cutoff aren't read at all.

Changing the setting makes the next scan re-send everything once. Chats that were on the dashboard but have no
usage after the cutoff are sent as empty segments, which clears their rows. `count-from off` sends everything
again. Joining again keeps the setting unless a new `--count-from` is given.

### Failures, updates and uninstalling

- **Server unreachable or refusing:** nothing is marked as sent, so the next run sends it. A revoked or deleted
  computer gets `401 unknown or revoked device; reinstall from the join page` on every run until it rejoins.
- **Hooks must never break Claude Code:** the hook command catches every error and always exits 0.
- **`update`** downloads `/tracker.py`, checks it is a tracker script, replaces the installed copy, refreshes the
  background job and hooks in the new version's format, and re-sends history once so new details reach the
  dashboard.
- **`uninstall`** removes the hooks and the background job; `--purge` also deletes `~/.teamtally`.

## The server

Node 22.13 or newer, no npm packages. The database is the built-in `node:sqlite`.

| File | Job |
|---|---|
| [`server/src/server.js`](../server/src/server.js) | Entry point: reads settings, refuses to start without `DASHBOARD_PASSWORD`, starts HTTP and the Slack scheduler |
| [`server/src/config.js`](../server/src/config.js) | Settings from environment variables |
| [`server/src/app.js`](../server/src/app.js) | Router, input checks, sign-in, join flow, rate limits, security headers, static files |
| [`server/src/db.js`](../server/src/db.js) | Schema and migrations, ingest, heartbeats, tracker status and every dashboard query |
| [`server/src/auth.js`](../server/src/auth.js) | Constant-time comparison, signed session cookie, SHA-256 |
| [`server/src/slack.js`](../server/src/slack.js) | Daily summary text and scheduler |
| [`server/public/`](../server/public) | Dashboard and join page: plain HTML, CSS and JavaScript |

### Requests

- A small router matches method and path; every route sets its own body size limit (4 KB for forms, 8 KB for
  pings and heartbeats, 50 MB for uploads) and authentication.
- Every input is checked: known tools and session types, lengths, hex segment IDs, ISO times, whole
  non-negative token counts, hours from 2023 up to 48 hours ahead, at most 5,000 segments per upload.
- Sign-in, join and install are limited to 30 attempts per 10 minutes per address and path. Behind nginx,
  `TRUST_PROXY=1` takes the address from `X-Forwarded-For`, which nginx overwrites rather than appends to.
- Every response carries security headers, including a strict Content-Security-Policy (`script-src 'self'`,
  no inline scripts or styles).
- Static files are read from disk on each request with `Cache-Control: no-cache`, so a new dashboard file is
  live as soon as it is copied in. `/tracker.py` serves the file at `TRACKER_PATH`.

### Who can call what

| Caller | Proves itself with | Can |
|---|---|---|
| Anyone | nothing | load the pages, `/healthz`, `/tracker.py` |
| Someone with the invite link | the **join code** (in the link's `#fragment`, so it isn't sent in page requests or logged by proxies) | list team names, join with a name and team, get a one-time install code |
| A new tracker | the **install code**: `ic_…`, single use, valid 24 hours, stored only as a SHA-256 hash | get a device token |
| A tracker | the **device token**: `tt_…`, sent as `Authorization: Bearer`, stored only as a SHA-256 hash | upload usage, ping, heartbeat |
| A dashboard user | the **dashboard password**, then a signed session cookie | read everything; change people, teams, accounts, computers, invite link and Slack (changes also need the `X-Teamtally: 1` header) |

The session cookie (`teamtally_session`) holds an expiry and an HMAC-SHA256 over the expiry and a hash of the dashboard
password, keyed with `SESSION_SECRET`. It lasts 30 days and is `HttpOnly`, `SameSite=Lax`, and `Secure` over
HTTPS. Changing the password signs everyone out. The `X-Teamtally` header on changes blocks cross-site form posts.

Making a new invite link (Team setup) replaces the join code; old links stop working, already-installed
trackers keep working. Revoking a computer makes its token stop working at once.

### Data model

SQLite in WAL mode, with foreign keys on and a 5-second busy timeout. Missing columns are added at start-up, so
upgrading needs no manual migration.

```
teams ─────────< people ─────────< devices            install_codes >── people
  id, name,        id, name,         id, token_hash,     code_hash, person_id,
  name_key         name_key,         hostname, os_user,  expires_at, used_at
                   team_id           tracker_version,
                       │             last_seen_at, revoked_at,
                       │             heartbeat_at, scheduled_at,
                       │             hooks_ok, background_ok, last_result
                       │
                       └────────< sessions >───────── accounts
                                    id, tool, session_key     id, tool, account_key,
                                    (unique per tool),        hint, label, person_id,
                                    kind, parent_key,         first_seen_at, last_seen_at
                                    root_key, project,
                                    client, client_version,
                                    started_at, last_activity_at,
                                    device_id, account_id
                                        │
                                        └────< usage_hourly
                                               (session_id, segment, model, hour) primary key,
                                               input, cached, cache_write, output, reasoning, calls

meta: join_code, slack_last_sent
```

- `hour` is hours since 1970-01-01 UTC. Each dashboard request passes the viewer's time-zone offset, so days
  and the time-of-day chart follow the viewer's clock.
- Names are matched without regard to capitalisation (`name_key`). Joining again with the same name reuses the
  person and moves them to the team they picked.
- Deleting a person deletes their computers, chats and usage. Deleting a team leaves its people with no team.
  Assigned accounts go back to unassigned when their person is deleted.

### Ingest

For each segment, in one transaction per upload:

1. Find the chat by `(tool, session_key)`. If it doesn't exist and the segment has no usage, stop: an empty
   segment only clears rows sent before, it never creates a chat or an account.
2. Record the account (first and last seen), then insert or update the chat. A chat always belongs to the
   person and computer that sent it most recently; its start only moves earlier and its last activity only
   later. Sub-agents without an account take the account of the chat that started them.
3. Delete the segment's old rows and insert the new ones. This is what makes uploads idempotent.
4. Mark the computer as seen, with its name and tracker version.

Session keys are unique per tool across the whole server, so the same chat re-sent from a re-installed
computer updates the existing chat instead of adding a second copy.

### Heartbeats and tracker status

Each heartbeat stores its time, and for the 5-minute job also `scheduled_at`, plus the hook and background-job
flags and the result. Status is worked out when the dashboard asks:

| Status | Rule |
|---|---|
| Revoked | the computer was revoked |
| Reporting | a background-job heartbeat in the last 20 minutes |
| Needs tracker update / Never reported | no heartbeat ever, with or without uploads |
| Background job stopped | heartbeats in the last 20 minutes, but none from the background job |
| Quiet (asleep or off) | last heartbeat within a day |
| Not reporting | nothing for over a day |

A person's status is their worst computer's status.

### Dashboard queries

Every number comes from `usage_hourly` joined to chats, people, teams and accounts, filtered by hour range and
any of team, person, app, model, session type and account. Usage counts for an account's assigned person when
there is one, otherwise for the computer's person. "Live" means activity within `LIVE_WINDOW_MINUTES`
(default 15), from chat activity times, which pings and uploads keep current. Chats with no usage rows never
appear in lists or totals.

### Slack summary

Every minute the scheduler checks whether it is past `SLACK_DIGEST_TIME` (server time zone, `TZ`) and the summary
for that day hasn't gone out (`meta.slack_last_sent`). If so, it posts yesterday's totals by team and person (or
team only) to the webhook. Team setup can preview the text or post it now.

## The dashboard

Plain HTML, CSS and JavaScript in `server/public`, no framework or build step, so it works under the strict
Content-Security-Policy.

- `app.js`: sign-in, filters and hash routes: `#overview`, `#people`, `#people/<id>`, `#setup`. Refreshes every
  30 seconds without replaying animations.
- `charts.js`: small SVG chart helpers (stacked columns, bar lists, sparklines, segmented bars) with hover
  details and a table view.
- `join.html` and `join.js`: the join page. It picks the Mac or Windows command from the visitor's system and
  can show both.
- Light and dark themes, a fixed colour for each app, token type and session type, and no animation for people
  who turn motion off.

## A typical deployment

This is how [OPERATIONS.md](OPERATIONS.md) sets it up on a small Linux server. Docker works too.

```
browser / tracker ──HTTPS──▶ teamtally.example.com (DNS A record) ──▶ Linux server
                                                                      nginx :443 (Let's Encrypt, auto-renewed)
                                                                        │  proxy, X-Forwarded-For overwritten
                                                                        ▼
                                                                      pm2 app "teamtally"
                                                                      Node 22.13+ on 127.0.0.1:8787
                                                                        │
                                                                        ▼
                                                                      ~/teamtally-data/usage.db
                                                                        │  cron, every night
                                                                        ▼
                                                                      ~/teamtally-data/backups/ (30 days)
```

The server only listens on 127.0.0.1; nginx is the only way in. pm2 restarts it if it stops and brings it back
after a reboot (`pm2 save`). Settings live in `server/.env` (mode 600), and the database lives outside the
code folder. Every night `deploy/backup_db.py` saves a checked, compressed copy made with SQLite's backup API,
so the server keeps running. Day-to-day steps are in [OPERATIONS.md](OPERATIONS.md).

## Security and privacy

- **Data minimisation:** see the table in the README. Emails are hashed, and only a masked hint is sent. Project
  names are folder names, never paths.
- **Secrets at rest:** install codes and device tokens are stored only as SHA-256 hashes. The dashboard password
  is never stored in the database. The tracker's `config.json` holds its device token with file mode 600.
- **Transport:** HTTPS through nginx, which redirects plain HTTP. Install commands are built from `PUBLIC_URL`,
  so trackers talk to the HTTPS address.
- **Abuse limits:** rate-limited sign-in and join, body size limits per route, strict input checks, and no
  inline script.
- **Trust model:** the tracker runs as the teammate and they can stop it. The design makes that visible (tracker
  status, hooks flag) rather than impossible.

## Design decisions

| Decision | Why | Trade-off |
|---|---|---|
| Read local logs instead of vendor APIs | Personal plans have no usage API, and logs cover every app and plan | Depends on the apps' log formats; parsers must follow format changes |
| Python standard library, single file | macOS and most developer PCs have Python; one file is easy to read and to hand out from the server | No third-party helpers |
| Node with `node:sqlite`, no packages | Nothing to install, patch or audit beyond Node itself | Needs Node 22.13+ |
| SQLite, one file | One small server, simple backups | One server process; plenty for a team |
| Hourly rows per chat and log file | Uploads stay idempotent (replace per file) while queries stay fast | Times finer than an hour aren't kept |
| Re-send whole changed files | Simple and always correct | Big active chats are re-parsed on each change |
| Hooks plus a 5-minute job | Hooks give instant "live", the job covers Codex and keeps reporting if hooks are removed | Up to 5 minutes' delay for Codex |

## Known gaps

- Plain ChatGPT chats (outside Codex) keep no local usage logs.
- Claude Code or Codex inside WSL keep logs in the Linux home folder, which isn't read yet.
- Windows support is unit-tested (in CI too) but hasn't yet run on a real Windows PC.
- Linux computers get no background job automatically; `install` prints the crontab line to add.
- Token counts are what the apps log, not billing.
- The backup script keeps its copies on the server's own disk; copying them elsewhere is up to you.
