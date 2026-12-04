# Changelog

## Unreleased

## 1.0.0 (2026-12-04)

First public release.

- Tracker for Claude Code and Codex (desktop apps, IDE extensions and CLIs) on macOS, Windows and Linux: reads
  their local logs, counts each model reply once, and sends only token counts. Claude Code hooks for instant
  live status, a 5-minute background job (LaunchAgent, Task Scheduler, or cron on Linux), heartbeats, and a
  count-from time to leave out earlier usage.
- Server with no npm dependencies (Node 22.13+, built-in SQLite): invite links with one-time install codes,
  device tokens, an ingest API whose uploads can be repeated safely, and rate-limited sign-in.
- Dashboard: overview, people and person pages, team setup, live chats, tracker status, cached and fresh input,
  sub-agents and auto-review rolled into their chats, filters, light and dark themes.
- Daily Slack summary.
- `npm run demo` with made-up data, Docker image and Compose file, pm2 and nginx files, and a nightly backup
  script.
