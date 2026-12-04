# Operations

Deploying, updating and looking after a Teamtally server, and helping teammates whose tracker isn't reporting.
How it works inside is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Suggested layout on a Linux server

| What | Where |
|---|---|
| Code | `~/teamtally`: a clone of this repository |
| Settings | `~/teamtally/server/.env` (mode 600, never committed) |
| Database | `~/teamtally-data/usage.db`, with its `-wal` and `-shm` files |
| Backups | `~/teamtally-data/backups/`: a compressed copy every night (kept 30 days), any made by hand, and `backup.log` |
| Nightly backup job | A line in the `crontab` of the user that runs pm2 (`crontab -l` shows it) |
| Process | pm2 app `teamtally` from [`deploy/pm2.config.cjs`](../deploy/pm2.config.cjs) |
| Web server | nginx site `/etc/nginx/sites-available/teamtally` from [`deploy/nginx-teamtally.conf`](../deploy/nginx-teamtally.conf), HTTPS certificate from Let's Encrypt (renewed by certbot) |
| DNS | an `A` record for your chosen name (for example `teamtally.example.com`) pointing at the server |
| Server logs | `pm2 logs teamtally` |

Nothing in this setup changes the system Node or other nginx sites, so the server can be shared with other apps.
A small VM is plenty: the server is one Node process and one SQLite file.

## First-time setup on a Linux server

1. **Code:** `git clone https://github.com/ankit961/teamtally.git ~/teamtally`.
2. **Node:** the server needs Node 22.13 or newer and no npm packages. If the system Node is older, install a
   newer one next to it (for example the official tarball from nodejs.org, or a version manager) and set
   `TEAMTALLY_NODE` to its `bin/node` so pm2 uses it.
3. **Settings:** `cd ~/teamtally && cp server/.env.example server/.env && chmod 600 server/.env`, then set at least:

   ```
   HOST=127.0.0.1
   PORT=8787
   PUBLIC_URL=https://teamtally.example.com
   TRUST_PROXY=1
   TZ=America/New_York
   DB_PATH=/home/<user>/teamtally-data/usage.db
   DASHBOARD_PASSWORD=<long random value>
   SESSION_SECRET=<long random value>
   ```

   `openssl rand -hex 24` makes a good random value. `TZ` is your team's time zone: it sets when the daily Slack
   summary goes out.
4. **Start:** `pm2 start deploy/pm2.config.cjs && pm2 save`. If pm2 isn't set to start at boot on this server yet,
   run `pm2 startup` once and follow what it prints.
5. **DNS:** add an `A` record for the name, pointing at the server.
6. **nginx and HTTPS** (needs sudo), from the repository folder. First replace `teamtally.example.com` in
   `deploy/nginx-teamtally.conf` with your name:

   ```bash
   sudo cp deploy/nginx-teamtally.conf /etc/nginx/sites-available/teamtally
   sudo ln -s /etc/nginx/sites-available/teamtally /etc/nginx/sites-enabled/teamtally
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d teamtally.example.com --redirect
   ```

   The site allows request bodies up to 50 MB, because a computer's first upload sends its whole history.
7. **Backups:** run `python3 deploy/backup_db.py --db ~/teamtally-data/usage.db` once (it makes the `backups`
   folder), then add the nightly line from "Backups and restore" below with `crontab -e`.
8. **Check:** `curl -s https://teamtally.example.com/healthz` prints `{"ok":true}`. Sign in, open **Team setup**
   and copy the invite link.

### With Docker instead

```bash
cp server/.env.example server/.env    # set DASHBOARD_PASSWORD, SESSION_SECRET, PUBLIC_URL and TRUST_PROXY=1
docker compose up -d
```

Or without Compose:

```bash
docker build -t teamtally .
docker run -d --restart unless-stopped -p 127.0.0.1:8787:8787 -v teamtally-data:/data --env-file server/.env teamtally
```

The database lives in the `teamtally-data` volume at `/data/usage.db`. Leave `HOST` and `DB_PATH` out of the env
file (the image sets them), put the same nginx site (or another HTTPS proxy) in front and keep `TRUST_PROXY=1`.
To back up, run `deploy/backup_db.py` against the volume's folder on the host, or stop the container and copy
the volume.

## Updating

Read the [changelog](../CHANGELOG.md), then pull the new version and run the tests:

```bash
cd ~/teamtally && git pull
cd tracker && python3 -m unittest test_tracker && cd ../server && npm test && cd ..
```

| What changed | What else to do |
|---|---|
| Dashboard or join page (`server/public/`) | Nothing. Files are read on each request, so the next page load gets them |
| Server code (`server/src/`) | `pm2 restart teamtally`. It takes a few seconds; trackers that hit the gap retry on their next run |
| Tracker (`tracker/tracker.py`) | New installs get it at once. Existing computers get it with `tracker.py update`, which also re-sends their history once |
| Settings (`server/.env`) | `pm2 restart teamtally` |
| Backup script (`deploy/backup_db.py`) | Nothing. The next nightly run uses the new file |

With Docker, `git pull && docker compose up -d --build`. Then check `/healthz`, and the dashboard if it changed.

## Backups and restore

The whole state is one SQLite file. [`deploy/backup_db.py`](../deploy/backup_db.py) copies it while the server
runs, using SQLite's backup API. A plain `cp` can miss usage that is still in the `-wal` file, or copy a page
while it's being written. Each copy is checked with `PRAGMA integrity_check`, compressed and saved as
`~/teamtally-data/backups/usage-YYYYMMDD-HHMMSS.db.gz` (mode 600). Nothing is saved if the check fails, or if
less than 1 GB of disk would be left (`--min-free-mb` changes that).

| Task | On the server |
|---|---|
| Back up now | `python3 ~/teamtally/deploy/backup_db.py --db ~/teamtally-data/usage.db` |
| Back up and keep it until you delete it | The same, with `--label before-cleanup` (any short name) |
| See the last runs | `tail ~/teamtally-data/backups/backup.log` |

**Every night** at 03:17 on the server's clock, this `crontab` line takes a backup, then removes unlabeled
backups older than 30 days:

```
17 3 * * * /usr/bin/python3 $HOME/teamtally/deploy/backup_db.py --db $HOME/teamtally-data/usage.db --keep-days 30 >> $HOME/teamtally-data/backups/backup.log 2>&1
```

Backup names and the log use the server's clock; put `TZ=<your zone>` before `/usr/bin/python3` to use another.
The job removes old backups only after it has saved a new one, and never removes labeled backups or any other
file in the folder. Each line in `backup.log` gives the backup's size and number of rows, which helps you find
the last good backup after a mistake.

The backups are on the same disk as the database. They cover mistakes and a damaged file, but not losing the
server. To cover that too, copy the `backups` folder to other storage now and then.

**Restore** a backup. Names sort oldest to newest in `ls ~/teamtally-data/backups`:

```bash
pm2 stop teamtally
cd ~/teamtally-data
python3 ~/teamtally/deploy/backup_db.py --db usage.db --label before-restore
rm -f usage.db-wal usage.db-shm
gunzip -c backups/usage-20261205-031700.db.gz > usage.db
pm2 start teamtally
```

The `before-restore` backup keeps the state you're replacing, in case you want it back. The server switches the
restored file to WAL mode when it starts. Computers that uploaded after the backup was taken send that usage
again only when their log files next change, or all of it after `tracker.py update`.

## Access and secrets

| Task | How |
|---|---|
| Change the dashboard password | Edit `DASHBOARD_PASSWORD` in `server/.env`, then `pm2 restart teamtally`. Everyone is signed out |
| Sign everyone out | Change `SESSION_SECRET` and restart |
| Stop an invite link from working | Team setup → **Make a new link**. Installed trackers keep working |
| Stop a computer from sending | Team setup → Computers → **Revoke**. Its tracker gets `401` from then on |
| Turn on the Slack summary | Set `SLACK_WEBHOOK_URL` (and `SLACK_DIGEST_TIME`), restart, then use **Preview** in Team setup |

## Common tasks

- **Move someone to another team or fix a name:** Team setup → People.
- **A shared computer, or one person on several accounts:** Team setup → Accounts, assign each account to its
  person.
- **Leave out a computer's earlier usage:** on that computer, `python3 ~/.teamtally/tracker.py count-from now`
  (or rejoin with `--count-from now`). Its earlier usage leaves the dashboard within a few minutes.
- **Remove a person and all their usage** (for example test data): there is no button for this yet. Back up
  first with a label (see "Backups and restore"), then on the server:

  ```bash
  python3 - <<'PY'
  import os, sqlite3
  db = sqlite3.connect(os.path.expanduser("~/teamtally-data/usage.db"), timeout=10)
  db.execute("PRAGMA foreign_keys = ON")
  with db:
      for row in db.execute("SELECT id, name FROM people ORDER BY id"):
          print(row)
      # db.execute("DELETE FROM people WHERE id = ?", (PERSON_ID,))  # also deletes their computers, chats and usage
  PY
  ```

  It is safe while the server runs. That person's trackers get `401` until they rejoin from the invite link.

## Troubleshooting

| Symptom | What to check |
|---|---|
| The dashboard doesn't load | `curl -s https://teamtally.example.com/healthz`, `pm2 status`, `pm2 logs teamtally --lines 50`, `sudo nginx -t` |
| A computer is **Quiet** or **Not reporting** | It may be asleep or off. On that computer, `tracker.py status` shows the last run and its result |
| **Background job stopped** | The 5-minute job was removed or turned off. Re-run the install command from the invite link on that computer, then revoke its old entry in Team setup |
| **Claude Code hooks removed** | Same fix: re-run the install command. Codex and Claude Code usage are still counted by the 5-minute job meanwhile |
| **Needs tracker update** | `python3 ~/.teamtally/tracker.py update` on that computer |
| The tracker says `401 unknown or revoked device` | The computer was revoked or its person was removed. Rejoin from the invite link |
| Someone's numbers look too low | `tracker.py status` shows a count-from time if one is set. In Team setup, check whether their account is assigned to someone else |
| No new backups, or `FAILED` in `backup.log` | The `FAILED` line says why (disk space, a failed check). `crontab -l` should show the backup line; run the "Back up now" command to test it |
| Uploads fail with `413` | nginx needs `client_max_body_size 50m` (it is in the provided site file) |
| Nothing arrives from a Windows PC | Task Scheduler → **Teamtally tracker**, and `py -3 "$env:USERPROFILE\.teamtally\tracker.py" status` |

Each computer logs problems to `~/.teamtally/tracker.log`.
