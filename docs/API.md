# HTTP API

Every endpoint the server offers, who can call it, and what it takes. The design behind it is in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Conventions

- Base address: the server's `PUBLIC_URL`, for example `https://teamtally.example.com`.
- Requests and responses are JSON (`Content-Type: application/json`), except the pages and `/tracker.py`.
- Errors come back as `{ "error": "what went wrong" }` with a fitting status: `400` bad input, `401` not signed
  in or bad credentials, `403` wrong join code or missing `X-Teamtally` header, `404` not found, `413` body too large,
  `429` too many attempts, `503` server not configured, `500` anything else (details only in the server log).
- Times are ISO 8601 in UTC (`2026-12-04T09:30:00Z`). Usage `hour` values are whole hours since
  1970-01-01 UTC.

### Authentication

| Kind | How to send it |
|---|---|
| Join code | `code` (or `join_code` for `/enroll`) in the JSON body. It comes from the invite link's `#code=` fragment |
| Install code | `code` in the body of `/install`. Single use, valid 24 hours |
| Device token | `Authorization: Bearer tt_…` |
| Dashboard | the `teamtally_session` cookie from `/login`. Requests other than `GET` also need the header `X-Teamtally: 1` |

Sign-in and the join endpoints are limited to 30 attempts per 10 minutes per client address and path.

## Public

| Method and path | Returns |
|---|---|
| `GET /healthz` | `{ "ok": true }` |
| `GET /tracker.py` | the current tracker script (the file at `TRACKER_PATH`) |
| `GET /`, `GET /join` and their assets | the dashboard and the join page |

## Signing in to the dashboard

| Method and path | Body | Returns |
|---|---|---|
| `POST /api/v1/login` | `{ "password": "…" }` | `{ "ok": true }` and a 30-day `teamtally_session` cookie. `401` if wrong, `503` if `DASHBOARD_PASSWORD` isn't set |
| `POST /api/v1/logout` | none | `{ "ok": true }`; clears the cookie |
| `GET /api/v1/me` | none | `{ "authenticated": true }` or `false` |

## Joining

| Method and path | Auth | Body | Returns |
|---|---|---|---|
| `POST /api/v1/join/teams` | join code | `{ "code" }` | `{ "teams": ["Backend", "iOS"] }` |
| `POST /api/v1/join` | join code | `{ "code", "name", "team" }` | `{ "person", "expires_at", "install_command", "install_command_windows" }`. The commands contain a new install code |
| `POST /api/v1/install` | install code | `{ "code", "hostname", "os_user", "tracker_version" }` | `{ "token": "tt_…", "person" }`. The token is shown only this once |
| `POST /api/v1/enroll` | join code | `{ "join_code", "name", "team", "hostname", "os_user", "tracker_version" }` | `{ "token", "person" }`. For `tracker.py install --join-code …` without the join page |

`name` is up to 80 characters and `team` up to 60. A name that already exists (any capitalisation) reuses
that person and moves them to the team given.

## Trackers

All three need the device token. A revoked or deleted computer gets `401` with
`unknown or revoked device; reinstall from the join page`.

### `POST /api/v1/ingest`

Upload usage. Body (up to 50 MB):

```json
{
  "tracker_version": "1.0.0",
  "hostname": "Asha's MacBook Pro",
  "segments": [
    {
      "tool": "claude_code",
      "session_key": "2f6c…",
      "segment": "9a1b3c4d5e6f7a8b",
      "kind": "main",
      "parent_key": null,
      "root_key": "2f6c…",
      "project": "shop-app",
      "client": "claude-desktop",
      "client_version": "2.1.334",
      "started_at": "2026-12-04T09:31:02Z",
      "last_activity_at": "2026-12-04T10:12:45Z",
      "account": { "key": "e:1f2e3d4c5b6a7980", "hint": "as•••@example.com" },
      "usage": [
        { "model": "claude-opus-5-5", "hour": 498994, "input": 1203400, "cached": 1150000,
          "cache_write": 41200, "output": 8800, "reasoning": 2100, "calls": 14 }
      ]
    }
  ]
}
```

| Segment field | Rules |
|---|---|
| `tool` | `claude_code` or `codex` |
| `session_key` | required, up to 200 characters, unique per tool |
| `segment` | the log file's ID: 1–64 lowercase hex characters |
| `kind` | `main` (default), `subagent` or `auto_review` |
| `parent_key`, `root_key` | the parent session and the main chat; `root_key` defaults to the parent's chat or the session itself |
| `project`, `client`, `client_version` | optional text (200, 80 and 80 characters) |
| `started_at`, `last_activity_at` | optional ISO times |
| `account` | optional `{ "key", "hint" }`; `key` is required inside it |
| `usage` | a list (up to 50,000 rows) of `{ model, hour, input, cached, cache_write, output, reasoning, calls }`: whole numbers ≥ 0, `hour` from 2023 up to 48 hours ahead. `input` includes `cached`; `output` includes `reasoning` |

At most 5,000 segments per request (the tracker sends 250). Each segment **replaces** the rows previously stored
for the same chat and `segment`, so sending the same data twice changes nothing. A segment with an empty
`usage` list clears that segment's rows; if the chat isn't known yet, it is ignored. Returns
`{ "accepted": <segments> }`.

### `POST /api/v1/ping`

Marks a Claude Code chat as live the moment it starts (sent by the session-start hook).

```json
{ "tool": "claude_code", "session_key": "2f6c…", "project": "shop-app",
  "account": { "key": "e:1f2e3d4c5b6a7980", "hint": "as•••@example.com" } }
```

### `POST /api/v1/heartbeat`

Sent after every tracker run, even when nothing changed.

```json
{ "trigger": "schedule", "hooks": true, "background": true, "result": "ok: 12 files, 340 replies",
  "tracker_version": "1.0.0", "hostname": "Asha's MacBook Pro" }
```

`trigger` is `schedule` (the 5-minute job), `hook` (Claude Code) or `manual`. `hooks` and `background` are
`true`, `false` or `null` (unknown). These drive the tracker status shown on the dashboard.

## Dashboard (signed in)

### Common query parameters

| Parameter | Meaning |
|---|---|
| `from`, `to` | ISO times; default the last 7 days; at most 400 days |
| `tzo` | the viewer's offset from UTC in minutes (`-300` for New York in winter, `330` for India), for days and time of day |
| `team` | a team ID, or `none` for people without a team |
| `person` | a person ID |
| `account` | an account ID, or `none` for unknown accounts |
| `tool` | `claude_code` or `codex` |
| `kind` | `main`, `subagent` or `auto_review` |
| `model` | a model name |
| `split` | for the time chart: `tool`, `token`, `model`, `team`, `person`, `kind`, `account` or `project` |
| `bucket` | `day` (default) or `hour` |

### Endpoints

| Method and path | Returns |
|---|---|
| `GET /api/v1/stats` | `totals` and `previous` (same length, just before), `series` (per bucket and split value), `trend` (fresh input, cached input and output per bucket), and `by_team`, `by_person`, `by_model`, `by_kind`, `by_client`, `by_project` (top 15), `by_account`, `hour_of_day` |
| `GET /api/v1/live` | `{ minutes, sessions }`: chats active within `LIVE_WINDOW_MINUTES` |
| `GET /api/v1/sessions` | `{ sessions }`; `limit` 1–500 (default 100), `sort` = `recent` or `total` |
| `GET /api/v1/filters` | the teams, people, models and accounts to offer as filters |
| `GET /api/v1/people` | `{ minutes, people }`: one card per person with usage, token mix, live chats, top model, computers and status |
| `GET /api/v1/people/:id` | `{ person, summary, models, live, chats, has_more, devices, status }`; chats are paged with `offset` and `limit` (1–100, default 30) |

Token totals are `input + output`; fresh input is `input − cached`.

## Team setup (signed in, changes need `X-Teamtally: 1`)

| Method and path | Body | Does |
|---|---|---|
| `GET /api/v1/admin` | none | teams, people, computers (with status), accounts, the invite link, and whether Slack is set up |
| `PATCH /api/v1/admin/people/:id` | `{ "name"?, "team"? }` | rename a person or move them to another team |
| `PATCH /api/v1/admin/accounts/:id` | `{ "label"?, "person_id"? }` | label an account, or assign it to a person (`null` to unassign) |
| `DELETE /api/v1/admin/devices/:id` | none | revoke a computer: its token stops working. Returns `{ "revoked" }` |
| `POST /api/v1/admin/teams` | `{ "name" }` | create a team |
| `PATCH /api/v1/admin/teams/:id` | `{ "name" }` | rename a team |
| `DELETE /api/v1/admin/teams/:id` | none | delete a team; its people are left without a team. Returns `{ "deleted" }` |
| `POST /api/v1/admin/invite/rotate` | none | make a new invite link; the old one stops working. Returns `{ "join_url" }` |
| `POST /api/v1/admin/slack/preview` | none | `{ "text", "configured" }`: yesterday's summary as it would be posted |
| `POST /api/v1/admin/slack/send` | none | post yesterday's summary now. `400` if `SLACK_WEBHOOK_URL` isn't set |
