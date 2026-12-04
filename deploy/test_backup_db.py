"""Tests for backup_db.py. Run from deploy/: python3 -m unittest -v test_backup_db"""
import gzip
import io
import os
import sqlite3
import stat
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_db as b  # noqa: E402

NIGHT = time.mktime((2026, 12, 5, 3, 17, 0, 0, 0, -1))  # local time


def make_live_db(path, people=50):
    """A WAL database like the server's, left open so its rows are still only in the -wal file."""
    db = sqlite3.connect(str(path))
    db.execute("PRAGMA journal_mode = WAL")
    db.execute("PRAGMA wal_autocheckpoint = 0")
    db.execute("CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
    db.execute("CREATE TABLE usage_hourly (person_id INTEGER REFERENCES people(id), hour INTEGER, tokens INTEGER)")
    db.execute("CREATE INDEX usage_by_hour ON usage_hourly (hour)")
    db.executemany("INSERT INTO people (name) VALUES (?)", [("Person %d" % i,) for i in range(people)])
    db.executemany("INSERT INTO usage_hourly VALUES (?, ?, ?)",
                   [(i % people + 1, 498994 + i, i * 7) for i in range(people * 4)])
    db.commit()
    return db


def unpack(packed, target):
    with gzip.open(str(packed), "rb") as src, open(str(target), "wb") as out:
        out.write(src.read())
    return sqlite3.connect(str(target))


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.db_path = self.dir / "usage.db"
        self.backups = self.dir / "backups"

    def tearDown(self):
        self._tmp.cleanup()

    def names(self):
        return sorted(p.name for p in self.backups.iterdir())


class BackupTests(Base):
    def test_copy_includes_the_wal_skips_unfinished_writes_and_restores_cleanly(self):
        live = make_live_db(self.db_path)
        try:
            self.assertGreater(os.path.getsize(str(self.db_path) + "-wal"), 0)  # the rows really are in the WAL
            live.execute("INSERT INTO people (name) VALUES ('not committed yet')")  # a write in progress
            path, info = b.backup(self.db_path, self.backups, now=NIGHT)
            live.rollback()
        finally:
            live.close()
        self.assertEqual(path.name, "usage-20261205-031700.db.gz")
        self.assertEqual(info["rows"], 250)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.backups.stat().st_mode), 0o700)
        self.assertEqual(self.names(), [path.name])  # no temp or side files left

        restored = unpack(path, self.dir / "restored.db")
        try:
            self.assertEqual(restored.execute("PRAGMA journal_mode").fetchone()[0], "delete")
            self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(restored.execute("SELECT count(*) FROM people").fetchone()[0], 50)
            self.assertEqual(restored.execute("SELECT sum(tokens) FROM usage_hourly").fetchone()[0],
                             sum(i * 7 for i in range(200)))
        finally:
            restored.close()

    def test_a_label_names_the_backup(self):
        make_live_db(self.db_path).close()
        path, _ = b.backup(self.db_path, self.backups, label="Before restore!", now=NIGHT)
        self.assertEqual(path.name, "usage-20261205-031700-before-restore.db.gz")
        with self.assertRaises(b.BackupError):
            b.backup(self.db_path, self.backups, label="!!!", now=NIGHT)

    def test_a_missing_database_is_reported_and_never_created(self):
        with self.assertRaises(b.BackupError):
            b.backup(self.dir / "missing.db", self.backups)
        self.assertFalse((self.dir / "missing.db").exists())

    def test_a_nearly_full_disk_saves_nothing(self):
        make_live_db(self.db_path).close()
        with self.assertRaises(b.BackupError) as caught:
            b.backup(self.db_path, self.backups, min_free_mb=10 ** 12)
        self.assertIn("Nothing was saved", str(caught.exception))
        self.assertEqual(self.names(), [])

    def test_a_damaged_database_saves_nothing(self):
        db = sqlite3.connect(str(self.db_path))
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
        db.execute("CREATE INDEX t_v ON t (v)")
        db.executemany("INSERT INTO t (v) VALUES (?)", [("value %05d" % i,) for i in range(2000)])
        db.commit()
        root = db.execute("SELECT rootpage FROM sqlite_master WHERE name = 't_v'").fetchone()[0]
        page_size = db.execute("PRAGMA page_size").fetchone()[0]
        db.close()
        with open(str(self.db_path), "r+b") as f:  # wreck the index's first page
            f.seek((root - 1) * page_size)
            f.write(b"\xff" * 64)
        with self.assertRaises(b.BackupError) as caught:
            b.backup(self.db_path, self.backups, now=NIGHT)
        self.assertIn("integrity check", str(caught.exception))
        self.assertEqual(self.names(), [])


class PruneTests(Base):
    @staticmethod
    def name_at(t, label=""):
        return "usage-%s%s.db.gz" % (time.strftime("%Y%m%d-%H%M%S", time.localtime(t)), "-" + label if label else "")

    def test_removes_only_old_unlabeled_backups_and_stale_temp_files(self):
        self.backups.mkdir()
        removed_expected = {
            self.name_at(NIGHT - 31 * b.DAY): True,
            self.name_at(NIGHT - 29 * b.DAY): False,
            self.name_at(NIGHT - b.DAY): False,
            self.name_at(NIGHT - 90 * b.DAY, "before-cleanup"): False,  # labeled: kept for good
            "usage-20261203-144200-before-test-cleanup.db": False,  # made by hand, not by this script
            "backup.log": False,
            ".usage-crashed.db.tmp": True,  # left by a run that crashed a while ago
            ".usage-crashed.db.tmp-wal": True,
            ".usage-running.gz.tmp": False,  # a run that is still going
        }
        for name in removed_expected:
            (self.backups / name).write_bytes(b"x")
        for name, age in ((".usage-crashed.db.tmp", 2 * b.DAY), (".usage-crashed.db.tmp-wal", 2 * b.DAY),
                          (".usage-running.gz.tmp", 60)):
            os.utime(str(self.backups / name), (NIGHT - age, NIGHT - age))

        removed = b.prune(self.backups, 30, now=NIGHT)
        self.assertEqual(sorted(removed), sorted(n for n, gone in removed_expected.items() if gone))
        self.assertEqual(self.names(), sorted(n for n, gone in removed_expected.items() if not gone))


class MainTests(Base):
    def test_the_nightly_job_backs_up_then_removes_old_backups(self):
        make_live_db(self.db_path).close()
        self.backups.mkdir()
        old = self.backups / "usage-20200101-031700.db.gz"
        old.write_bytes(b"x")
        out = io.StringIO()
        with redirect_stdout(out):
            code = b.main(["--db", str(self.db_path), "--keep-days", "30"])
        self.assertEqual(code, 0)
        self.assertFalse(old.exists())
        self.assertEqual(len(self.names()), 1)
        self.assertRegex(self.names()[0], r"^usage-\d{8}-\d{6}\.db\.gz$")
        self.assertIn("backup ok", out.getvalue())
        self.assertIn("250 rows", out.getvalue())
        self.assertIn("removed 1 older than 30 days", out.getvalue())

    def test_one_row_is_not_rows(self):
        db = sqlite3.connect(str(self.db_path))
        db.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)")
        db.execute("INSERT INTO settings VALUES ('join_code', 'x')")
        db.commit()
        db.close()
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(b.main(["--db", str(self.db_path)]), 0)
        self.assertIn(", 1 row, ", out.getvalue())

    def test_a_failure_exits_1_with_the_reason(self):
        err = io.StringIO()
        with redirect_stderr(err):
            code = b.main(["--db", str(self.dir / "missing.db"), "--keep-days", "30"])
        self.assertEqual(code, 1)
        self.assertIn("backup FAILED: There is no database", err.getvalue())


if __name__ == "__main__":
    unittest.main()
