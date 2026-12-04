# Teamtally

**See how your team uses Claude Code and Codex.** Teamtally is a small, self-hosted dashboard that shows who
uses which models and how many tokens (cached input, fresh input and output), per person, team, account and
project, live and over time, with an optional daily summary in Slack.

[![CI](https://github.com/ankit961/teamtally/actions/workflows/ci.yml/badge.svg)](https://github.com/ankit961/teamtally/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22.13+](https://img.shields.io/badge/node-22.13%2B-339933)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-3776AB)
![No dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img alt="Teamtally overview: total, cached, fresh and output tokens, tokens over time by tool, and usage by team, session type and app" src="docs/images/overview.png">
</picture>

It works with the **desktop apps, IDE extensions and CLIs** of both tools, on **Mac, Windows and Linux**, and
on **any plan**, including ChatGPT Plus and Claude Pro or Max, which have no admin usage API. A small tracker on
each computer reads the usage logs both apps already keep, and sends only numbers: never prompts, replies,
code or file paths.

```
 each Mac, Windows or Linux computer          your server                             your team
┌──────────────────────────────┐  HTTPS  ┌────────────────────────────────┐   ┌──────────────────┐
│ Claude Code and Codex logs   │────────▶│ API (Node 22.13+, no packages) │──▶│ dashboard in a   │
│ tracker.py (Python, no deps) │ numbers │ SQLite: hourly usage per chat  │   │ browser          │
│ runs when a Claude Code chat │  only   │ dashboard and join page        │──▶│ daily Slack post │
│ starts or stops, and every   │         └────────────────────────────────┘   └──────────────────┘
│ 5 minutes                    │
└──────────────────────────────┘
```

- **Nothing to install but Node and Python.** The server uses Node's built-in SQLite and no npm packages. The
  tracker is one Python file that uses only the standard library.
- **One command to join.** Teammates open an invite link, enter their name and team, and paste one command.
- **Counts every reply exactly once.** Both apps copy replies into several log files; Teamtally tracks which
  file owns each reply, so totals match the logs. Sub-agents and Codex auto-review runs are counted too.
- **Private by design.** Only token counts, model names, times and folder names leave a computer. Emails are
  hashed and masked.
- **Notices when tracking stops.** Every computer reports in every 5 minutes, and the dashboard shows which ones
  went quiet.

| Read next | |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How it works inside: tracker, server, data model, counting rules, security |
| [docs/API.md](docs/API.md) | Every HTTP endpoint, who can call it and what it takes |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Deploying, updating, backups, secrets and troubleshooting |

## Try it with demo data

You need [Node.js](https://nodejs.org) 22.13 or newer. There is nothing to `npm install`.

```bash
git clone https://github.com/ankit961/teamtally.git
cd teamtally/server
npm run demo
```

Open http://localhost:8787 and sign in with the password `demo`. The demo fills a separate database with two
months of made-up usage for nine people, then starts the server. Nothing is sent anywhere.

## Run your own server

```bash
cd server
cp .env.example .env      # set DASHBOARD_PASSWORD, SESSION_SECRET and PUBLIC_URL
npm start
```

Or with Docker, from the repository root:

```bash
cp server/.env.example server/.env      # then fill it in
docker compose up -d
```

Teammates' computers need to reach the server, so put it behind HTTPS on an address they can open (and set
`TRUST_PROXY=1` behind a proxy). [docs/OPERATIONS.md](docs/OPERATIONS.md) walks through a Linux server with pm2,
nginx and Let's Encrypt, nightly backups, updates and restores.

## Add your team

1. Open the dashboard, go to **Team setup** and copy the invite link.
2. Share it, for example in Slack. Each person opens it, enters **their name and team**, and gets one
   command for their computer: **Terminal on a Mac or Linux** or **PowerShell on Windows** (the page picks the
   right one).
3. They paste the command once on each computer. It installs the tracker into `~/.teamtally`, adds two Claude
   Code hooks (session start and stop), sets up the 5-minute background job and sends their past usage.
   Install codes work once and expire after 24 hours.

<p align="center"><img alt="The join page: name, team and a button that gives the install command" src="docs/images/join.png" width="460"></p>

To leave out a computer's earlier usage, add ` --count-from now` at the end of the Mac or Linux command before
pressing Return, or use a date such as `--count-from 2026-12-04`. Only usage from that time on is sent. On
Windows, run the `count-from` command (below) right after installing instead.

**Windows:** the tracker needs Python 3 with the `py` launcher (the python.org installer includes it). If it is
missing, the command says so: run `winget install -e --id Python.Python.3.12`, open a new PowerShell window, and
paste the command again. The background job is a hidden Task Scheduler task called **Teamtally tracker** (every
5 minutes and at sign-in, run with `pythonw` so no window flashes).

**Linux:** the hooks work as on a Mac, but the 5-minute job isn't set up for you. The install command prints the
line to add with `crontab -e`:

```
*/5 * * * * "/usr/bin/python3" "/home/you/.teamtally/tracker.py" scan --quiet --trigger schedule
```

## What you see

- **Overview:** total tokens, **cached input, fresh (non-cached) input and output**, chats, people and live
  chats, each with a trend line. Usage over time, split by app, token type, model, team, person, session
  type, account or project. Breakdowns by team, app, person, model, project, account and time of day.
- **People:** one card per person with a live badge, token mix, chats and tracker status. Open a person to
  see their live chats, models, computers and every chat. Each chat's sub-agents and Codex auto-review runs
  are counted inside it, not listed on their own.
- **Team setup:** the invite link, computers and their tracker status, people, teams, accounts and Slack.

Every view filters by date range, team, person, app, model, session type and account. Light and dark themes
follow your system.

<img alt="People: one card per person with live chats, token mix, top model and tracker status" src="docs/images/people.png">

<details>
<summary>A person's page</summary>

<img alt="One person: totals, token mix, live chat, models and computers" src="docs/images/person.png">
</details>

**Tracker status**, per computer:

| Status | Meaning |
|---|---|
| Reporting | The 5-minute background job reported in the last 20 minutes |
| Background job stopped | Only the Claude Code hooks are reporting, so someone turned the job off |
| Quiet (asleep or off) | No report for over 20 minutes, but some in the last day |
| Not reporting | Nothing for over a day |
| Needs tracker update | An old tracker that uploads but doesn't send heartbeats |
| Never reported | Joined, but the install command never ran |

A "Claude Code hooks removed" flag shows next to the status when the hooks are gone.

## Commands on a teammate's computer

Mac and Linux commands are shown. On Windows, use `py -3 "$env:USERPROFILE\.teamtally\tracker.py"` instead of
`python3 ~/.teamtally/tracker.py`.

| Command | What it does |
|---|---|
| `python3 ~/.teamtally/tracker.py status` | Who it reports as, the count-from time, the last run and its result, hooks and background job |
| `python3 ~/.teamtally/tracker.py update` | Get the latest tracker from the server, refresh the hooks and background job, and re-send history once |
| `python3 ~/.teamtally/tracker.py count-from now` | Send only usage from now on (or a time like `12h`, `3d`, `2026-12-04`, `"2026-12-04 09:30"`). Earlier usage already on the dashboard is removed |
| `python3 ~/.teamtally/tracker.py count-from off` | Send all usage again, including earlier usage |
| `python3 ~/.teamtally/tracker.py scan --dry-run --since 7d` | Show what would be counted, without sending anything |
| `python3 ~/.teamtally/tracker.py uninstall --purge` | Remove the hooks and background job, and delete the tracker's local files |

Dates and times for `count-from` use the computer's own clock. Running the install command again (for example
to change team) re-sends the computer's usage and keeps its count-from time.

## What is sent, and what never leaves the computer

| Sent | Never sent |
|---|---|
| tool, model, hour, token counts (input, cached, output, reasoning) | prompts or replies |
| session ids and session type (main, sub-agent, auto-review) | code or file contents |
| project folder name (not the path), app name and version | file paths, git remotes or branches |
| the account: a scrambled id and a masked email (`as•••@example.com`) | passwords or sign-in tokens |
| computer name, OS user name, tracker version and status | anything from before a computer's count-from time |

The tracker is one readable file, [tracker/tracker.py](tracker/tracker.py). Anyone can check what it sends
with `scan --dry-run`, and your server hands out exactly that file at `/tracker.py`.

## How counting works

- **Each model reply counts once.** Both apps copy replies into several log files (streamed replies,
  resumed sessions and carried-over running totals). The tracker remembers which file owns each reply ID, so
  nothing is counted twice. On one busy Mac, 117,632 replies appeared 188,877 times in 30 days.
- **Input includes cached input, and output includes reasoning (thinking).** Total = input + output. Fresh
  input = input − cached.
- **Sub-agents, workflow agents and Codex auto-review count too.** They have their own session types and
  roll up into the chat that started them. They are often most of the usage.
- **Accounts:** Codex logs every chat's ChatGPT account. Claude Code logs the signed-in account in newer
  sessions; for others, the tracker notes who is signed in when each session starts. Older Claude sessions
  without account details show as "Unknown account" rather than being guessed.
- **Shared computers:** in Team setup, assign an account to a person and its usage counts for them, whichever
  computer it ran on.

The full rules are under "Counting rules" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Settings

Set these in `server/.env` (see [server/.env.example](server/.env.example)).

| Variable | Default | What it does |
|---|---|---|
| `DASHBOARD_PASSWORD` | required | Password for the dashboard. Changing it signs everyone out |
| `SESSION_SECRET` | random at each start | Signs dashboard sign-ins. Set it so sign-ins survive restarts |
| `PUBLIC_URL` | the address the page was opened with | Public address used in invite links, install commands and Slack. No trailing slash |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | Where the server listens. Use `HOST=127.0.0.1` behind a proxy |
| `TRUST_PROXY` | `0` | Set to `1` behind nginx or a load balancer, so client addresses and HTTPS are read from `X-Forwarded-*` |
| `DB_PATH` | `server/data/usage.db` | The SQLite database. Keep it outside the app folder and back it up |
| `JOIN_CODE` | random | The first invite code, used only when the database has none yet. Make a new link any time in Team setup |
| `LIVE_WINDOW_MINUTES` | `15` | A chat counts as live if it had activity within this many minutes |
| `SLACK_WEBHOOK_URL` | empty | A Slack Incoming Webhook for the daily summary |
| `SLACK_DIGEST_TIME` | `09:30` | When to post yesterday's totals, in the server's time zone (`TZ`) |
| `SLACK_SHOW_PEOPLE` | `1` | Set to `0` to post team totals only |
| `TRACKER_PATH` | `tracker/tracker.py` | The tracker file the server hands out at `/tracker.py` |

### Slack

Create an **Incoming Webhook** for your channel in Slack, set `SLACK_WEBHOOK_URL` and restart. The server
posts yesterday's totals by team and person every day at `SLACK_DIGEST_TIME`. Team setup has **Preview** and
**Post now** buttons.

## Repository layout

```
tracker/
  tracker.py                the per-computer tracker (Python 3.9+, standard library only)
  test_tracker.py           tracker tests
server/
  src/server.js             entry point: reads settings, starts HTTP and the Slack scheduler
  src/app.js                HTTP router, input checks, sign-in, join flow, static files
  src/db.js                 SQLite schema, migrations, ingest and every dashboard query
  src/auth.js               password check, signed session cookie, hashing
  src/slack.js              daily summary text and scheduler
  src/config.js             settings from environment variables
  public/                   dashboard and join page (plain HTML, CSS and JavaScript)
  scripts/demo.js           made-up data for trying the dashboard (npm run demo)
  test/api.test.js          server tests (node:test)
deploy/
  pm2.config.cjs            pm2 process file
  nginx-teamtally.conf      nginx site (HTTPS added with certbot)
  backup_db.py              database backup, run every night by cron on the server
  test_backup_db.py         backup tests
docs/                       architecture, API and operations guides, screenshots
Dockerfile                  container image for the server
docker-compose.yml          the server and its data volume
```

## Development

```bash
cd tracker && python3 -m unittest -v test_tracker
```

```bash
cd server && npm test
```

```bash
cd deploy && python3 -m unittest -v test_backup_db
```

```bash
cd server && npm run dev    # restarts on changes; reads server/.env.local if it exists
```

The server has no npm dependencies and the tracker uses only the Python standard library. Keep it that way:
teammates paste one command, and the server runs anywhere Node 22.13+ does. To try a tracker against a local
server without touching your real setup, point `TEAMTALLY_HOME` at an empty folder and pass
`--no-hooks --no-launchd` to `install`. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Limits

- Plain **ChatGPT chats** (not Codex) keep no local usage logs, so they can't be tracked this way.
- Usage from Claude Code or Codex running inside **WSL** is kept in the Linux home folder and isn't read by a
  Windows tracker. Installing the tracker inside WSL, as on Linux, should work but hasn't been tried.
- It relies on trust: a teammate can uninstall the tracker or set a count-from time. Tracker status shows when
  a computer stops reporting (a computer that is asleep or off also stops, so "Quiet" isn't proof it was
  removed). Revoking a computer stops it from sending.
- Windows support is unit-tested (on Windows too, in CI) but hasn't yet been used on a real Windows PC; try it on
  one machine before rolling it out.
- The log formats aren't public APIs. When Claude Code or Codex change them, the parsers need to follow.
- Token counts are what the apps log, not invoices. Plan-based billing (Pro, Max, Plus) isn't per token.

## Contributing and security

Bug reports, fixes and log-format updates are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report
security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Teamtally is an independent project, not affiliated with or endorsed by Anthropic or OpenAI.
Claude and Claude Code are trademarks of Anthropic; ChatGPT and Codex are trademarks of OpenAI.
