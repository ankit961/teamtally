"""Tests for the per-computer tracker. Run: python3 -m unittest -v test_tracker"""
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="teamtally-test-"))
os.environ["TEAMTALLY_HOME"] = str(TMP / "state")
os.environ["TEAMTALLY_CLAUDE_DIRS"] = str(TMP / "claude" / "projects")
os.environ["TEAMTALLY_CODEX_DIRS"] = str(TMP / "codex" / "sessions")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import tracker as t  # noqa: E402

CLAUDE = TMP / "claude" / "projects"
CODEX = TMP / "codex" / "sessions"
HOUR = 1796292000 // 3600  # 2026-12-03T10:00:00Z


def write_jsonl(path, rows, append=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a" if append else "w") as fh:
        for r in rows:
            fh.write(json.dumps(r, separators=(",", ":")) + "\n")


def c_msg(mid, model="claude-opus-4-8", ts="2026-12-03T10:15:00.000Z", inp=10, cr=1000, cw=200, out=50,
          think=0, session="s1", side=False, agent=None, cwd="/Users/x/shop-app"):
    line = {"parentUuid": None, "isSidechain": side, "cwd": cwd, "sessionId": session, "version": "2.1.334",
            "entrypoint": "claude-desktop", "requestId": "req_" + mid, "type": "assistant", "timestamp": ts,
            "message": {"id": mid, "model": model, "role": "assistant", "content": [{"type": "text", "text": "hi"}],
                        "usage": {"input_tokens": inp, "cache_read_input_tokens": cr,
                                  "cache_creation_input_tokens": cw, "output_tokens": out,
                                  "output_tokens_details": {"thinking_tokens": think}, "iterations": [{}]}}}
    if agent:
        line["agentId"] = agent
    return line


def c_email(email, session="s1"):
    return {"type": "attachment", "sessionId": session, "timestamp": "2026-12-03T10:14:00.000Z",
            "attachment": {"type": "session_context", "context": {"userEmail": email}}}


def c_org(org, session="s1"):
    return {"type": "attachment", "sessionId": session, "timestamp": "2026-12-03T10:14:00.000Z",
            "attachment": {"type": "credential_org", "organizationUuid": org}}


def x_meta(sid, source="vscode", user="user-1", account="acct-1", ts="2026-12-03T10:00:00.000Z", root=None):
    return {"timestamp": ts, "type": "session_meta",
            "payload": {"id": sid, "session_id": root or sid, "timestamp": ts, "cwd": "/Users/x/api-server",
                        "originator": "Codex Desktop", "cli_version": "0.171.0", "source": source,
                        "creator_user_id": user, "creator_account_id": account}}


def x_turn(turn, model, ts="2026-12-03T10:01:00.000Z"):
    return {"timestamp": ts, "type": "turn_context", "payload": {"turn_id": turn, "model": model, "cwd": "/x"}}


def x_rec(rid, turn, inp, cached, out, rsn=0, ts="2026-12-03T10:02:00.000Z"):
    return {"timestamp": ts, "type": "token_usage_record",
            "payload": {"response_id": rid, "turn_id": turn, "thread_id": "t", "session_id": "t",
                        "usage": {"input_tokens": inp, "cached_input_tokens": cached, "cache_write_input_tokens": 0,
                                  "output_tokens": out, "reasoning_output_tokens": rsn,
                                  "total_tokens": inp + out}}}


def x_count(total, last, ts="2026-12-03T10:03:00.000Z"):
    def u(v):
        return {"input_tokens": v[0], "cached_input_tokens": v[1], "cache_write_input_tokens": 0,
                "output_tokens": v[2], "reasoning_output_tokens": 0, "total_tokens": v[0] + v[2]}
    return {"timestamp": ts, "type": "event_msg",
            "payload": {"type": "token_count", "info": {"total_token_usage": u(total), "last_token_usage": u(last)}}}


def mem_claimer():
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE seen (k INTEGER PRIMARY KEY, file_id INTEGER NOT NULL)")
    c = t.Claimer(db)
    c.file_id = 1
    return c


def total(seg, field):
    return sum(r[field] for r in seg["usage"])


class Clean(unittest.TestCase):
    def setUp(self):
        for d in (TMP / "state", TMP / "claude", TMP / "codex"):
            shutil.rmtree(d, ignore_errors=True)
        CLAUDE.mkdir(parents=True)
        CODEX.mkdir(parents=True)


class HelperTests(unittest.TestCase):
    def test_timestamps(self):
        self.assertEqual(t.ts_epoch("2026-12-03T10:00:00.123Z"), HOUR * 3600)
        self.assertEqual(t.ts_epoch("2026-12-03T15:30:00+05:30"), HOUR * 3600)
        self.assertIsNone(t.ts_epoch("garbage"))

    def test_email_is_pulled_out_of_claude_context_sentence(self):
        sentence = ("The user's email address is asha@example.com. Use this email address only to identify "
                    "the user, such as for authorship.")
        self.assertEqual(t.find_email(sentence), "asha@example.com")
        self.assertIsNone(t.find_email("no address here"))

    def test_mask_email(self):
        self.assertEqual(t.mask_email("Asha.Rao@Example.com"), "As•••@example.com")
        self.assertEqual(t.mask_email("al@example.net"), "a•••@example.net")

    def test_since(self):
        self.assertIsNone(t.parse_since("all"))
        self.assertAlmostEqual(t.parse_since("2d"), time.time() - 2 * 86400, delta=5)

    def test_count_from_times(self):
        now = HOUR * 3600 + 3600  # 2026-12-03T11:00:00Z
        self.assertEqual(t.parse_count_from("now", now=now), now)
        self.assertEqual(t.parse_count_from("2H", now=now), now - 7200)
        local = time.mktime(time.strptime("2026-12-03 09:30", "%Y-%m-%d %H:%M"))  # this computer's clock
        self.assertEqual(t.parse_count_from("2026-12-03 09:30", now=local + 60), int(local))
        self.assertEqual(t.parse_count_from("2026-12-03T09:30", now=local + 60), int(local))
        for bad in ("yesterday", "", "2026-13-40", "2027-01-01"):  # a date in the future would hide everything
            with self.assertRaises(SystemExit):
                t.parse_count_from(bad, now=now)


class ClaudeParsing(Clean):
    def test_streamed_reply_counted_once_with_final_numbers(self):
        f = CLAUDE / "proj" / "s1.jsonl"
        write_jsonl(f, [c_msg("m1", out=5), c_msg("m1", out=40), c_msg("m1", out=50, think=20),
                        c_msg("m2", model="claude-opus-5-5", inp=2, cr=0, cw=100, out=9)])
        segs, counted, dups = t.claude_segments(str(f), "main", str(CLAUDE), mem_claimer())
        self.assertEqual((counted, dups), (2, 0))
        seg = segs[0]
        self.assertEqual(seg["session_key"], "s1")
        self.assertEqual(seg["root_key"], "s1")
        self.assertEqual(seg["kind"], "main")
        self.assertEqual(seg["project"], "shop-app")
        self.assertEqual(seg["client"], "claude-desktop")
        by_model = {r["model"]: r for r in seg["usage"]}
        self.assertEqual(by_model["claude-opus-4-8"]["input"], 10 + 1000 + 200)  # input includes cache
        self.assertEqual(by_model["claude-opus-4-8"]["cached"], 1000)
        self.assertEqual(by_model["claude-opus-4-8"]["output"], 50)
        self.assertEqual(by_model["claude-opus-4-8"]["reasoning"], 20)
        self.assertEqual(by_model["claude-opus-5-5"]["input"], 102)
        self.assertEqual(by_model["claude-opus-4-8"]["hour"], HOUR)

    def test_synthetic_replies_ignored(self):
        f = CLAUDE / "proj" / "s1.jsonl"
        write_jsonl(f, [c_msg("m1", model="<synthetic>")])
        segs, counted, _ = t.claude_segments(str(f), "main", str(CLAUDE), mem_claimer())
        self.assertEqual(counted, 0)
        self.assertEqual(segs, [])

    def test_subagent_file(self):
        f = CLAUDE / "proj" / "s1" / "subagents" / "agent-abc.jsonl"
        write_jsonl(f, [c_msg("m9", side=True, agent="abc")])
        segs, _, _ = t.claude_segments(str(f), "subagent", str(CLAUDE), mem_claimer())
        self.assertEqual(segs[0]["kind"], "subagent")
        self.assertEqual(segs[0]["session_key"], "s1/abc")
        self.assertEqual(segs[0]["parent_key"], "s1")
        self.assertEqual(segs[0]["root_key"], "s1")  # grouped under its main chat

    def test_workflow_subagents_two_levels_down_are_found(self):
        main = CLAUDE / "proj" / "s1.jsonl"
        plain = CLAUDE / "proj" / "s1" / "subagents" / "agent-a1.jsonl"
        flow = CLAUDE / "proj" / "s1" / "subagents" / "workflows" / "wf_123" / "agent-w9.jsonl"
        write_jsonl(main, [c_msg("m0")])
        write_jsonl(plain, [c_msg("m1", side=True, agent="a1")])
        write_jsonl(flow, [c_msg("m2", side=True)])  # no agentId in the log: key falls back to the path
        found = {(kind, Path(path).name) for tool, kind, path, _root in t.list_log_files() if tool == "claude_code"}
        self.assertEqual(found, {("main", "s1.jsonl"), ("subagent", "agent-a1.jsonl"), ("subagent", "agent-w9.jsonl")})
        segs, _, _ = t.claude_segments(str(flow), "subagent", str(CLAUDE), mem_claimer())
        self.assertEqual((segs[0]["session_key"], segs[0]["parent_key"]), ("s1/workflows/wf_123/agent-w9", "s1"))

    def test_reply_copied_into_resumed_session_counts_once(self):
        claim = mem_claimer()
        a, b = CLAUDE / "proj" / "s1.jsonl", CLAUDE / "proj" / "s2.jsonl"
        write_jsonl(a, [c_msg("m1"), c_msg("m2")])
        write_jsonl(b, [c_msg("m1", session="s2"), c_msg("m2", session="s2"), c_msg("m3", session="s2")])
        claim.file_id = 1
        _, c1, d1 = t.claude_segments(str(a), "main", str(CLAUDE), claim)
        claim.file_id = 2
        segs, c2, d2 = t.claude_segments(str(b), "main", str(CLAUDE), claim)
        self.assertEqual((c1, d1, c2, d2), (2, 0, 1, 2))
        self.assertEqual(total(segs[0], "calls"), 1)
        claim.file_id = 1  # re-reading the first file still counts its own replies
        _, c1b, _ = t.claude_segments(str(a), "main", str(CLAUDE), claim)
        self.assertEqual(c1b, 2)


    def test_count_from_keeps_only_later_replies(self):
        f = CLAUDE / "proj" / "s1.jsonl"
        write_jsonl(f, [c_msg("m1", ts="2026-12-03T09:50:00.000Z", out=5),
                        c_msg("m2", ts="2026-12-03T10:20:00.000Z", out=7),
                        c_msg("m3", ts="2026-12-03T11:05:00.000Z", out=9)])
        claim = mem_claimer()
        segs, counted, dups = t.claude_segments(str(f), "main", str(CLAUDE), claim, t.ts_epoch("2026-12-03T10:10:00Z"))
        seg = segs[0]
        self.assertEqual((counted, dups, total(seg, "output")), (2, 0, 16))
        self.assertEqual(seg["started_at"], "2026-12-03T10:20:00Z")  # the first reply that counts
        claim.file_id = 2
        self.assertFalse(claim("c:m1"))  # the earlier reply is still owned here, so a copy elsewhere can't count


class CodexParsing(Clean):
    def test_count_from_with_reply_records_and_running_totals(self):
        cutoff = t.ts_epoch("2026-12-03T10:02:30Z")
        f = CODEX / "rollout-new.jsonl"
        write_jsonl(f, [x_meta("th-5"), x_turn("t1", "gpt-6.2-sol"),
                        x_rec("r1", "t1", 100, 0, 5, ts="2026-12-03T10:02:00.000Z"),
                        x_rec("r2", "t1", 300, 0, 7, ts="2026-12-03T10:03:00.000Z")])
        segs, counted, _ = t.codex_segments(str(f), str(CODEX), mem_claimer(), cutoff)
        self.assertEqual((counted, total(segs[0], "input")), (1, 300))
        self.assertEqual(segs[0]["started_at"], "2026-12-03T10:03:00Z")  # not the chat's earlier start
        g = CODEX / "rollout-old2.jsonl"  # older format: count only the increase after the cutoff
        write_jsonl(g, [x_meta("th-6"), x_turn("t1", "gpt-5"),
                        x_count((100, 0, 5), (100, 0, 5), ts="2026-12-03T10:02:00.000Z"),
                        x_count((400, 0, 12), (300, 0, 7), ts="2026-12-03T10:03:00.000Z")])
        segs, counted, _ = t.codex_segments(str(g), str(CODEX), mem_claimer(), cutoff)
        self.assertEqual((counted, total(segs[0], "input"), total(segs[0], "output")), (1, 300, 7))

    def test_records_model_per_turn_and_account(self):
        f = CODEX / "2026" / "12" / "03" / "rollout-a.jsonl"
        write_jsonl(f, [x_meta("th-1"), x_turn("t1", "gpt-6.2-sol"), x_rec("r1", "t1", 1000, 800, 50, 10),
                        x_turn("t2", "gpt-6.2-astra"), x_rec("r2", "t2", 2000, 1500, 70),
                        x_rec("r3", "t1", 500, 0, 5)])
        segs, counted, _ = t.codex_segments(str(f), str(CODEX), mem_claimer())
        seg = segs[0]
        self.assertEqual(counted, 3)
        self.assertEqual((seg["session_key"], seg["kind"], seg["client"]), ("th-1", "main", "Codex Desktop"))
        self.assertEqual(seg["root_key"], "th-1")
        by_model = {r["model"]: r for r in seg["usage"]}
        self.assertEqual(by_model["gpt-6.2-sol"]["input"], 1500)   # r1 + r3 (turn t1), cached included
        self.assertEqual(by_model["gpt-6.2-sol"]["cached"], 800)
        self.assertEqual(by_model["gpt-6.2-sol"]["reasoning"], 10)
        self.assertEqual(by_model["gpt-6.2-astra"]["output"], 70)
        self.assertTrue(seg["account"]["key"].startswith("x:"))

    def test_running_totals_carried_from_an_earlier_file_are_not_recounted(self):
        f = CODEX / "rollout-old.jsonl"
        big = 6_500_000_000
        write_jsonl(f, [x_meta("th-2"), x_turn("t1", "gpt-5"),
                        x_count((big + 100, 90, 5), (100, 90, 5)),
                        x_count((big + 100, 90, 5), (100, 90, 5)),          # repeated event
                        x_count((big + 400, 290, 12), (300, 200, 7))])
        segs, counted, _ = t.codex_segments(str(f), str(CODEX), mem_claimer())
        self.assertEqual(counted, 2)
        self.assertEqual(total(segs[0], "input"), 400)
        self.assertEqual(total(segs[0], "output"), 12)

    def test_subagents_auto_review_and_cross_file_dedupe(self):
        claim = mem_claimer()
        spawn = {"subagent": {"thread_spawn": {"parent_thread_id": "th-1", "depth": 1}}}
        guard = {"subagent": {"other": "guardian"}}
        a, b = CODEX / "rollout-sub.jsonl", CODEX / "rollout-guard.jsonl"
        write_jsonl(a, [x_meta("th-3", source=spawn, root="th-1"), x_turn("t1", "gpt-6.2-sol"), x_rec("r7", "t1", 10, 0, 1)])
        write_jsonl(b, [x_meta("th-4", source=guard, user="user-2", account="acct-9", root="th-1"),
                        x_turn("t9", "codex-auto-review"), x_rec("r7", "t9", 10, 0, 1), x_rec("r8", "t9", 30, 0, 2)])
        sa, _, _ = t.codex_segments(str(a), str(CODEX), claim)
        claim.file_id = 2
        sb, cb, db = t.codex_segments(str(b), str(CODEX), claim)
        self.assertEqual((sa[0]["kind"], sa[0]["parent_key"]), ("subagent", "th-1"))
        self.assertEqual(sb[0]["kind"], "auto_review")
        self.assertEqual((sa[0]["root_key"], sb[0]["root_key"]), ("th-1", "th-1"))  # both filed under the chat
        self.assertEqual((cb, db), (1, 1))
        self.assertNotEqual(sa[0]["account"]["key"], sb[0]["account"]["key"])


class ScanFlow(Clean):
    def setUp(self):
        super().setUp()
        self.calls = []
        self.server_down = False
        self._orig = t.http_post

        def fake(server, path, body, token=None, timeout=60):
            if self.server_down:
                raise t.ApiError(503, "down")
            self.calls.append((path, json.loads(json.dumps(body))))
            return {"accepted": len(body.get("segments", []))}
        t.http_post = fake
        self.cfg = {"server": "http://test", "token": "tok"}

    def tearDown(self):
        t.http_post = self._orig

    def sent(self):
        return [s for path, body in self.calls if path == "/api/v1/ingest" for s in body["segments"]]

    def ingests(self):
        return [c for c in self.calls if c[0] == "/api/v1/ingest"]

    def beats(self):
        return [body for path, body in self.calls if path == "/api/v1/heartbeat"]

    def test_incremental_scans_resume_and_retry(self):
        s1 = CLAUDE / "proj" / "s1.jsonl"
        write_jsonl(s1, [c_email("The user's email address is asha@example.com. Use this email address only to "
                                 "identify the user."), c_msg("m1", out=5), c_msg("m1", out=50)])
        write_jsonl(CODEX / "rollout-a.jsonl", [x_meta("th-1"), x_turn("t1", "gpt-6.2-sol"), x_rec("r1", "t1", 100, 0, 9)])
        self.assertEqual(t.scan(self.cfg, quiet=True), 0)
        segs = self.sent()
        self.assertEqual(len(segs), 2)
        claude = next(s for s in segs if s["tool"] == "claude_code")
        self.assertEqual(claude["account"]["hint"], "as•••@example.com")
        self.assertNotIn("_email", claude)
        self.assertNotIn("asha@example.com", json.dumps(self.calls))  # raw email never leaves the computer

        self.calls.clear()
        t.scan(self.cfg, quiet=True)
        self.assertEqual(self.ingests(), [])  # nothing changed, nothing uploaded...
        self.assertEqual(len(self.beats()), 1)  # ...but the tracker still says it is alive

        time.sleep(0.01)
        write_jsonl(s1, [c_msg("m2", ts="2026-12-03T11:05:00.000Z", out=7)], append=True)
        t.scan(self.cfg, quiet=True)
        seg = self.sent()[0]
        self.assertEqual(total(seg, "calls"), 2)  # whole session re-sent, still counted once each
        self.assertEqual(sorted(r["hour"] for r in seg["usage"]), [HOUR, HOUR + 1])

        self.calls.clear()
        write_jsonl(CLAUDE / "proj" / "s2.jsonl",
                    [c_msg("m1", session="s2"), c_msg("m2", session="s2"), c_msg("m3", session="s2", out=3)])
        self.server_down = True
        self.assertEqual(t.scan(self.cfg, quiet=True), 1)
        self.server_down = False
        t.scan(self.cfg, quiet=True)  # retried after the failure
        seg = self.sent()[0]
        self.assertEqual((seg["session_key"], total(seg, "calls")), ("s2", 1))

    def test_heartbeat_says_how_it_ran_and_full_resend_happens_once(self):
        write_jsonl(CLAUDE / "proj" / "s1.jsonl", [c_msg("m1")])
        t.scan(self.cfg, quiet=True, trigger="schedule")
        beat = self.beats()[-1]
        self.assertEqual((beat["trigger"], beat["tracker_version"]), ("schedule", t.VERSION))
        self.assertTrue(beat["result"].startswith("ok:"))
        t.request_full_resend()  # what `update` does
        self.calls.clear()
        t.scan(self.cfg, quiet=True)
        self.assertEqual(len(self.sent()), 1)  # unchanged file re-sent once
        self.calls.clear()
        t.scan(self.cfg, quiet=True)
        self.assertEqual(self.ingests(), [])  # and only once

    def test_dry_run_sends_and_keeps_nothing(self):
        write_jsonl(CLAUDE / "proj" / "s1.jsonl", [c_msg("m1")])
        t.scan(self.cfg, dry_run=True, quiet=True)
        self.assertEqual(self.calls, [])
        t.scan(self.cfg, quiet=True)
        self.assertEqual(len(self.sent()), 1)

    def test_accounts_from_org_and_from_signed_in_timeline(self):
        write_jsonl(CLAUDE / "proj" / "a.jsonl", [c_email("priya@example.com", "a"), c_org("org-1", "a"),
                                                  c_msg("m1", session="a")])
        write_jsonl(CLAUDE / "proj" / "b.jsonl", [c_org("org-1", "b"), c_msg("m2", session="b")])
        # signed in as dev@example.org since 09:00 UTC; session c starts 10:15 with no account in its log
        (TMP / "claude" / ".claude.json").write_text(json.dumps(
            {"oauthAccount": {"emailAddress": "dev@example.org", "organizationUuid": "org-2"}}))
        db = t.open_state()
        t.record_claude_accounts(db, [CLAUDE], at=t.ts_epoch("2026-12-03T09:00:00Z"))
        db.commit()
        db.close()
        write_jsonl(CLAUDE / "proj" / "c.jsonl", [c_msg("m3", session="c")])
        write_jsonl(CLAUDE / "proj" / "d.jsonl", [c_msg("m4", session="d", ts="2026-11-01T10:00:00.000Z")])
        t.scan(self.cfg, quiet=True)
        acct = {s["session_key"]: s.get("account") for s in self.sent()}
        self.assertEqual(acct["a"]["hint"], "pr•••@example.com")
        self.assertEqual(acct["b"]["key"], acct["a"]["key"])  # org-only session resolved to the same person
        self.assertEqual(acct["c"]["hint"], "d•••@example.org")  # short names reveal one letter
        self.assertIsNone(acct["d"])  # before tracking started: unknown, not guessed


    def test_count_from_sends_only_later_usage_and_clears_chats_sent_before(self):
        write_jsonl(CLAUDE / "proj" / "s1.jsonl", [c_msg("m1", session="s1")])
        write_jsonl(CLAUDE / "proj" / "s2.jsonl", [c_msg("m2", session="s2"),
                                                   c_msg("m3", session="s2", ts="2026-12-03T11:30:00.000Z", out=9)])
        t.scan(self.cfg, quiet=True)
        self.assertEqual(len(self.sent()), 2)  # everything, before a count-from time is set
        t.request_full_resend()  # what the count-from command does
        self.calls.clear()
        t.scan(dict(self.cfg, count_from="2026-12-03T11:00:00Z"), quiet=True)
        segs = {s["session_key"]: s for s in self.sent()}
        self.assertEqual(segs["s1"]["usage"], [])  # sent before, so an empty update clears it on the server
        self.assertEqual([(r["hour"], r["output"]) for r in segs["s2"]["usage"]], [(HOUR + 1, 9)])
        self.assertNotIn("10:15", json.dumps(segs["s2"]))  # no trace of the earlier reply

    def test_a_resend_asked_for_during_a_scan_is_kept_for_the_next_one(self):
        write_jsonl(CLAUDE / "proj" / "s1.jsonl", [c_msg("m1")])
        listing = t.list_log_files

        def count_from_meanwhile():
            t.request_full_resend()  # what count-from or update does while this scan is under way
            return listing()
        t.list_log_files = count_from_meanwhile
        try:
            t.scan(self.cfg, quiet=True)
        finally:
            t.list_log_files = listing
        self.calls.clear()
        t.scan(self.cfg, quiet=True)
        self.assertEqual(len(self.sent()), 1)  # the next run re-sends the unchanged file
        self.calls.clear()
        t.scan(self.cfg, quiet=True)
        self.assertEqual(self.ingests(), [])  # and only that once

    def test_new_computer_with_count_from_sends_nothing_from_before(self):
        old = CLAUDE / "proj" / "old.jsonl"
        write_jsonl(old, [c_msg("m1", session="old")])
        then = t.ts_epoch("2026-12-03T10:00:00Z")
        os.utime(old, (then, then))  # last written two hours before the cutoff: not even read
        write_jsonl(CODEX / "rollout-a.jsonl", [x_meta("th-1"), x_turn("t1", "gpt-6.2-sol"), x_rec("r1", "t1", 100, 0, 9)])
        t.scan(dict(self.cfg, count_from="2026-12-03T12:00:00Z"), quiet=True)
        self.assertEqual(self.ingests(), [])  # nothing from before the cutoff leaves the computer
        db = t.open_state()
        self.assertEqual([r[0] for r in db.execute("SELECT path FROM files")], [str(CODEX / "rollout-a.jsonl")])
        db.close()


class InstallFlow(Clean):
    def setUp(self):
        super().setUp()
        self.calls, self.spawned = [], []
        self._orig = (t.http_post, t.spawn_bg)

        def fake(server, path, body, token=None, timeout=60):
            self.calls.append(path)
            return {"token": "tok-%d" % len(self.calls), "person": {"name": "Sam", "team": "iOS"}}
        t.http_post, t.spawn_bg = fake, self.spawned.append

    def tearDown(self):
        t.http_post, t.spawn_bg = self._orig

    def run_cli(self, *args):
        with redirect_stdout(io.StringIO()):
            return t.main(list(args))

    def install(self, *extra):
        return self.run_cli("install", "--server", "http://test", "--code", "ic_x", "--no-hooks", "--no-launchd",
                            "--no-scan", *extra)

    def test_count_from_checked_first_kept_on_rejoin_and_everything_resent_once(self):
        with self.assertRaises(SystemExit):
            self.install("--count-from", "next week")
        self.assertEqual(self.calls, [])  # a typo doesn't use up the one-time install code
        self.assertEqual(self.install("--count-from", "2026-12-03"), 0)
        cfg = t.load_config()
        self.assertEqual(cfg["count_from"], t.iso(time.mktime(time.strptime("2026-12-03", "%Y-%m-%d"))))
        db = t.open_state()
        self.assertNotIn(t.kv_get(db, "force_full"), (None, "", "0"))  # joining (again) re-sends everything once
        db.close()
        self.install()  # joining again without the option keeps the earlier choice
        self.assertEqual((t.load_config()["count_from"], t.load_config()["token"]), (cfg["count_from"], "tok-2"))

    def test_count_from_command_sets_and_clears(self):
        self.install()
        self.assertEqual(self.run_cli("count-from", "2h"), 0)
        self.assertAlmostEqual(t.ts_epoch(t.load_config()["count_from"]), time.time() - 7200, delta=5)
        self.assertEqual(self.run_cli("count-from", "off"), 0)
        self.assertNotIn("count_from", t.load_config())
        self.assertEqual(self.spawned, [["scan", "--quiet"]] * 2)  # each change re-sends in the background


class HookInstall(unittest.TestCase):
    def test_add_is_idempotent_and_remove_restores(self):
        d = Path(tempfile.mkdtemp(prefix="teamtally-hooks-"))
        settings = d / "settings.json"
        original = {"model": "opus", "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "say done"}]}]}}
        settings.write_text(json.dumps(original))
        t.add_claude_hooks(settings, Path("/u/.teamtally/tracker.py"), "/usr/bin/python3")
        t.add_claude_hooks(settings, Path("/u/.teamtally/tracker.py"), "/usr/bin/python3")
        data = json.loads(settings.read_text())
        self.assertEqual(data["model"], "opus")
        stop_cmds = [h["command"] for g in data["hooks"]["Stop"] for h in g["hooks"]]
        self.assertEqual(stop_cmds.count("say done"), 1)
        self.assertEqual(sum(t.HOOK_MARK in c for c in stop_cmds), 1)
        self.assertEqual(len(data["hooks"]["SessionStart"]), 1)
        self.assertTrue((d / "settings.json.bak-teamtally").exists())
        self.assertTrue(t.remove_claude_hooks(settings))
        self.assertEqual(json.loads(settings.read_text()), original)

    def test_plist_runs_scan_every_five_minutes(self):
        p = t.plist_dict("/usr/bin/python3", "/u/.teamtally/tracker.py")
        self.assertEqual(p["ProgramArguments"][-4:], ["scan", "--quiet", "--trigger", "schedule"])
        self.assertEqual((p["StartInterval"], p["RunAtLoad"]), (300, True))  # and again after every restart


class WindowsSupport(unittest.TestCase):
    def test_hook_command_uses_forward_slashes(self):
        cmd = t.hook_command(r"C:\Python312\pythonw.exe", r"C:\Users\asha\.teamtally\tracker.py", windows=True)
        self.assertEqual(cmd, '"C:/Python312/pythonw.exe" "C:/Users/asha/.teamtally/tracker.py" hook')
        self.assertIn(t.HOOK_MARK, cmd)

    def test_task_runs_every_five_minutes_hidden_and_at_sign_in(self):
        from xml.dom import minidom
        doc = t.windows_task_xml(r"C:\Python312\pythonw.exe", r"C:\Users\a&b\.teamtally\tracker.py",
                                 r"DESK\asha", start="2026-12-03T10:00:00")
        for part in ("<Interval>PT5M</Interval>", "<LogonTrigger>", r"<UserId>DESK\asha</UserId>",
                     "<MultipleInstancesPolicy>IgnoreNew", "<Hidden>true</Hidden>", "<StartWhenAvailable>true",
                     "scan --quiet --trigger schedule", "a&amp;b"):
            self.assertIn(part, doc)
        minidom.parseString(doc.encode("utf-16"))  # well-formed, in the encoding schtasks reads


class LinuxSupport(unittest.TestCase):
    def test_cron_line_runs_a_scheduled_scan_every_five_minutes(self):
        line = t.cron_line("/usr/bin/python3", "/home/asha/.teamtally/tracker.py")
        self.assertEqual(line, '*/5 * * * * "/usr/bin/python3" "/home/asha/.teamtally/tracker.py" '
                               'scan --quiet --trigger schedule')  # "schedule" so the dashboard shows Reporting


if __name__ == "__main__":
    unittest.main()
