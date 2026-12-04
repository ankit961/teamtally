#!/usr/bin/env python3
"""Back up the Teamtally database while the server keeps running.

  python3 deploy/backup_db.py --db ~/teamtally-data/usage.db                        back up now
  python3 deploy/backup_db.py --db ~/teamtally-data/usage.db --label before-cleanup  back up, kept until deleted by hand
  python3 deploy/backup_db.py --db ~/teamtally-data/usage.db --keep-days 30          the nightly job: back up, then remove
                                                                                     unlabeled backups older than 30 days

Each backup is a consistent copy made with SQLite's backup API, so usage that is still in the -wal file is
included. The copy is checked with PRAGMA integrity_check, compressed and saved next to the database as
backups/usage-YYYYMMDD-HHMMSS[-label].db.gz (mode 600), named on this computer's clock (set TZ to change it).
Nothing is saved if the check fails or the disk is nearly full. The job only ever removes unlabeled backups,
and only after a new one was saved.

Restore, with the server stopped: rm -f usage.db-wal usage.db-shm && gunzip -c BACKUP.db.gz > usage.db

Python 3.8+, standard library only.
"""
import argparse
import gzip
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

DAY = 86400
BACKUP_NAME = re.compile(r"^usage-(\d{8}-\d{6})(?:-([a-z0-9-]+))?\.db\.gz$")
TEMP_NAME = re.compile(r"^\.usage-.*\.tmp(?:-wal|-shm|-journal)?$")
TEMP_PREFIX = ".usage-"


class BackupError(Exception):
    pass


def human(n):
    """1536 -> '1.5 KB'."""
    size = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            return "%d B" % size if unit == "B" else "%.1f %s" % (size, unit)
        size /= 1024


def clean_label(label):
    """'Before restore!' -> 'before-restore'."""
    text = re.sub(r"[^a-z0-9]+", "-", (label or "").lower()).strip("-")[:40].strip("-")
    if label and not text:
        raise BackupError("A label needs letters or digits, for example before-restore.")
    return text


def file_size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def copy_and_check(db_path, target):
    """Copy the live database into target with SQLite's backup API (one consistent snapshot, -wal included),
    turn the copy into a single self-contained file and check it. Returns the number of rows in its tables."""
    # mode=rw: never create a database that isn't there. The backup API only reads from it.
    src = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=rw", uri=True, timeout=30)
    try:
        dst = sqlite3.connect(target)
        try:
            src.backup(dst)
            mode = dst.execute("PRAGMA journal_mode = DELETE").fetchone()[0]
            if str(mode).lower() != "delete":
                raise BackupError("The copy stayed in %s mode." % mode)
            try:
                problems = [row[0] for row in dst.execute("PRAGMA integrity_check")]
            except sqlite3.DatabaseError as e:
                problems = [str(e)]
            if problems != ["ok"]:
                raise BackupError("The copy failed SQLite's integrity check: %s" % "; ".join(problems[:3]))
            tables = [row[0] for row in dst.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")]
            return sum(dst.execute('SELECT count(*) FROM "%s"' % t.replace('"', '""')).fetchone()[0] for t in tables)
        finally:
            dst.close()
    finally:
        src.close()


def check_packed(path, expected):
    """Read the compressed file back: gzip checks its CRC, and the length must match the copy."""
    total = 0
    with gzip.open(path, "rb") as packed:
        while True:
            chunk = packed.read(1 << 20)
            if not chunk:
                break
            total += len(chunk)
    if total != expected:
        raise BackupError("The compressed copy reads back as %d bytes instead of %d." % (total, expected))


def fsync_dir(path):
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def backup(db_path, dest, label="", now=None, min_free_mb=1024):
    """Save one checked, compressed copy of the database in dest. Returns (path, details)."""
    db_path = Path(db_path).expanduser()
    if not db_path.is_file():
        raise BackupError("There is no database at %s." % db_path)
    dest = Path(dest).expanduser()
    label = clean_label(label)
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)

    estimate = file_size(db_path) + file_size(str(db_path) + "-wal")
    free = shutil.disk_usage(str(dest)).free
    if free < 2 * estimate + min_free_mb * 1024 * 1024:
        raise BackupError("Only %s of disk is free; a backup needs about %s and leaves at least %d MB free. "
                          "Nothing was saved." % (human(free), human(2 * estimate), min_free_mb))

    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(now))
    final = dest / ("usage-%s%s.db.gz" % (stamp, "-" + label if label else ""))
    raw = packed = None
    try:
        fd, raw = tempfile.mkstemp(prefix=TEMP_PREFIX, suffix=".db.tmp", dir=str(dest))  # mode 600
        os.close(fd)
        rows = copy_and_check(db_path, raw)
        size = os.path.getsize(raw)
        fd, packed = tempfile.mkstemp(prefix=TEMP_PREFIX, suffix=".gz.tmp", dir=str(dest))
        with os.fdopen(fd, "wb") as out:
            with gzip.GzipFile(filename="", mode="wb", fileobj=out, compresslevel=6, mtime=0) as z, \
                    open(raw, "rb") as src:
                shutil.copyfileobj(src, z, 1 << 20)
            out.flush()
            os.fsync(out.fileno())
        check_packed(packed, size)
        os.replace(packed, final)  # appears whole or not at all
        fsync_dir(dest)
    finally:
        leftovers = [packed] if packed else []
        if raw:
            leftovers += [raw, raw + "-wal", raw + "-shm", raw + "-journal"]
        for path in leftovers:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
    return final, {"rows": rows, "size": size, "packed": final.stat().st_size}


def prune(dest, keep_days, now=None):
    """Remove unlabeled backups older than keep_days, judged by the time in their name, and temp files that a
    run which crashed left behind. Labeled backups and every other file stay. Returns the names removed."""
    now = time.time() if now is None else now
    removed = []
    for entry in sorted(Path(dest).expanduser().iterdir()):
        if not entry.is_file():
            continue
        match = BACKUP_NAME.match(entry.name)
        if match and not match.group(2):
            try:
                made = time.mktime(time.strptime(match.group(1), "%Y%m%d-%H%M%S"))
            except (ValueError, OverflowError):
                continue
            old = made < now - keep_days * DAY
        elif TEMP_NAME.match(entry.name):
            old = entry.stat().st_mtime < now - DAY
        else:
            continue
        if old:
            entry.unlink()
            removed.append(entry.name)
    return removed


def main(argv=None):
    p = argparse.ArgumentParser(description="Back up the Teamtally database while the server keeps running.")
    p.add_argument("--db", required=True, help="the database file (the server's DB_PATH)")
    p.add_argument("--dir", help="where backups go (default: a backups folder next to the database)")
    p.add_argument("--label", default="", help="name a backup to keep until it's deleted by hand, e.g. before-restore")
    p.add_argument("--keep-days", type=int, help="after backing up, remove unlabeled backups older than this many days")
    p.add_argument("--min-free-mb", type=int, default=1024, help="never leave less disk free than this (default 1024)")
    a = p.parse_args(argv)
    if a.keep_days is not None and a.keep_days < 1:
        p.error("--keep-days must be 1 or more")

    db = Path(a.db).expanduser()
    dest = Path(a.dir).expanduser() if a.dir else db.parent / "backups"
    now = time.time()
    when = time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(now))
    try:
        path, info = backup(db, dest, a.label, now=now, min_free_mb=a.min_free_mb)
    except (BackupError, sqlite3.Error, OSError) as e:
        print("%s backup FAILED: %s" % (when, e), file=sys.stderr, flush=True)
        return 1
    rows = "%s row%s" % (format(info["rows"], ","), "" if info["rows"] == 1 else "s")
    print("%s backup ok: %s (%s, %s, %s compressed)"
          % (when, path, human(info["size"]), rows, human(info["packed"])), flush=True)
    if a.keep_days:
        try:
            removed = prune(dest, a.keep_days, now=now)
        except OSError as e:
            print("%s removing old backups FAILED: %s" % (when, e), file=sys.stderr, flush=True)
            return 1
        if removed:
            print("%s removed %d older than %d days: %s" % (when, len(removed), a.keep_days, ", ".join(removed)),
                  flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
