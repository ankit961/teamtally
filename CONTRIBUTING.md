# Contributing

Thanks for helping. Bug reports, fixes and updates for new Claude Code or Codex log formats are all welcome.

## Principles

These keep Teamtally easy to trust and easy to run. Pull requests that break them are unlikely to be merged.

- **No dependencies.** The tracker uses only the Python 3.9+ standard library and stays a single file, because
  teammates install it with one pasted command and anyone should be able to read it. The server uses no npm
  packages: Node 22.13+ and its built-in `node:sqlite` only. The dashboard is plain HTML, CSS and JavaScript with
  no build step.
- **Numbers only.** Prompts, replies, code, file contents, file paths, git details and credentials never leave
  a computer. Emails are hashed and only a masked hint is sent. A change that sends anything new must say so in
  the README's "What is sent" table.
- **Count exactly once.** Totals must match the logs: no double counting of replies copied between files, and
  nothing missed (sub-agents are often most of the usage).
- **Never break the host app.** The Claude Code hook must return at once, print nothing and always exit 0.

## Running it

```bash
cd tracker && python3 -m unittest -v test_tracker     # tracker
cd server && npm test                                 # server
cd deploy && python3 -m unittest -v test_backup_db    # backup script
cd server && npm run demo                             # the dashboard with made-up data
```

To try a tracker against a local server without touching your real setup, point `TEAMTALLY_HOME` at an empty
folder and install with `--no-hooks --no-launchd`. `TEAMTALLY_CLAUDE_DIRS` and `TEAMTALLY_CODEX_DIRS` replace
the log folders it reads, and `scan --dry-run` shows what would be counted without sending anything.

## Log format changes

Claude Code and Codex change their log files from time to time. When a parser needs to follow:

1. Add a test in `tracker/test_tracker.py` with the smallest log lines that show the new format. Write them by
   hand or scrub them: no real emails (use `example.com`), names, paths, prompts or replies.
2. Fix the parser, keeping older formats working.
3. Update "Counting rules" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Pull requests

- Keep each one focused, and add or update tests for what it changes. CI runs the tracker tests on Linux, macOS
  and Windows, the server tests on Node 22.13 and 24, and builds the Docker image.
- Update the docs that describe what you changed: the README, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
  [docs/API.md](docs/API.md) or [docs/OPERATIONS.md](docs/OPERATIONS.md).
- Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).
- If you change `tracker/tracker.py`, bump its `VERSION`. Servers hand out the new file, and teammates get it
  with `tracker.py update`.
- Server changes must keep working with databases from earlier versions: add missing columns in `migrate()`
  in `server/src/db.js` instead of asking people to migrate by hand.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
