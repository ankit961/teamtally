# Security

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately through GitHub instead:
**Security → Report a vulnerability** on this repository. Include what you found, how to reproduce it, and
what an attacker could do with it.

Once a fix is out, the advisory is published with credit to you, unless you'd rather stay anonymous.

## Supported versions

Fixes go into the latest release. Update the server with `git pull` (or rebuild the Docker image), and
trackers with `tracker.py update`.

## What Teamtally protects

How sign-in, invite links, install codes and device tokens work, what is stored and what never leaves a
computer, is described under "Security and privacy" in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). In short:

- the tracker sends token counts, model names, times and folder names, never prompts, replies, code or paths;
- install codes and device tokens are stored only as SHA-256 hashes, and the dashboard password isn't kept in the
  database;
- the dashboard is one shared password with a signed, `HttpOnly` cookie, so run it over HTTPS and share the
  password only with people who should see everyone's usage.
