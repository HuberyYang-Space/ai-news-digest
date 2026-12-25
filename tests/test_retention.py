import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ops"))
import retention

NOW = datetime(2026, 12, 25, 3, 23, tzinfo=timezone.utc)


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj))
    return sha256(path.read_bytes()).hexdigest()


class RetentionTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.pointer = self.root / "web/ai-news-digest"
        self.pointer.parent.mkdir()
        self.issue = self.root / "data/issues/001.json"
        self.sha = save(self.issue, dict(number=1, startDate="2026-12-01T00:00:00Z",
                                         endDate="2026-12-25T03:13:21.946Z", sections=[1]))
        self.current = self.release("a")
        self.pointer.symlink_to(self.current / "ai-news-digest")
        self.old = self.snapshot("2026-12-11")
        self.recent = self.snapshot("2026-12-12", "2026-12-11T16:00:00Z")
        (self.root / "state").mkdir()

    def release(self, version):
        temp = self.root / "releases/build"
        digest = save(temp / "release.json", dict(issueNumber=1, codeVersion=version * 40,
                                                  files=[dict(file="001.json", sha256=self.sha)]))
        save(temp / "ai-news-digest/index.html", "page")
        path = temp.with_name("1-" + digest[:20])
        temp.rename(path)
        return path

    def snapshot(self, date, captured=None):
        path = self.root / f"data/snapshots/{date}.json"
        save(path, dict(collectedAt=captured or date + "T01:00:00Z", items=[], errors=[]))
        return path

    def manifest(self):
        files = [dict(name=str(p.relative_to(self.root)), sha256=sha256(p.read_bytes()).hexdigest())
                 for p in (self.root / "data").glob("*/*.json")]
        files.append(dict(name="release.json", sha256=sha256((self.current / "release.json").read_bytes()).hexdigest()))
        return dict(files=files, release=1, environment="production")

    def candidates(self, now=NOW):
        return [item.path for item in retention.plan(self.root, self.manifest(), now)]

    def test_dates_gaps_midnight_and_future(self):
        self.snapshot("2026-11-30")
        self.snapshot("2026-12-09", "2026-12-10T01:00:00Z")
        self.snapshot("2026-12-32")
        self.snapshot("2027-01-01")
        self.assertEqual(self.candidates(), [self.old])
        self.assertEqual(self.candidates(NOW - timedelta(days=1)), [])

    def test_missed_weeks_keep_lookback_and_unpublished_days(self):
        for day in [23, 24, 25, 26]:
            self.snapshot(f"2026-12-{day}")
        self.assertEqual(set(self.candidates(NOW + timedelta(days=21))),
                         {self.old, self.recent, self.old.with_name("2026-12-23.json")})

    def test_pending_broken_or_unactivated_archive(self):
        pending = self.root / "state/pending.json"
        save(pending, dict(frozenIssue=True))
        self.assertEqual(self.candidates(), [])
        pending.unlink()
        extra = self.issue.with_name("002.json")
        save(extra, {})
        self.assertEqual(self.candidates(), [])
        extra.unlink()
        self.assertEqual(list(retention.plan(self.root, {}, NOW)), [])
        self.issue.write_text("{}")
        self.assertEqual(self.candidates(), [])

    def test_only_known_noncurrent_releases(self):
        previous = self.release("b")
        oldest = self.release("c")
        self.assertEqual(self.candidates(), [self.old])
        record = self.root / "state/previous-release.json"
        save(record, dict(current=self.current.name, previous=previous.name))
        self.assertEqual(set(self.candidates()), {self.old, oldest})
        self.pointer.unlink()
        self.pointer.symlink_to(previous / "ai-news-digest")
        self.assertEqual(self.candidates(), [])

    def test_pairs_inflight_and_private_status(self):
        exchange = self.root / "exchange/production/collect"
        private = self.root / "state/receipts/collect"
        name = "snapshot-2026-12-01-17-1"
        receipt = dict(transferId=name, status="accepted")
        public = exchange / f"receipts/{name}.json"
        save(exchange / "receipts/status.json", {})
        save(private / public.name, receipt)
        future = datetime.now(timezone.utc) + timedelta(days=15)
        self.assertNotIn(private / public.name, self.candidates(future))
        save(public, receipt)
        self.assertIn(private / public.name, self.candidates(future))
        save(exchange / f"inbox/{name}.ready/manifest.json", {})
        self.assertNotIn(private / public.name, self.candidates(future))
        self.assertNotIn(exchange / "receipts/status.json", self.candidates(future))

    def test_abandoned_and_rejected_packets(self):
        inbox = self.root / "exchange/production/collect/inbox"
        partial = inbox / "snapshot-2026-12-01-1-1.part"
        save(partial / "manifest.json", {})
        other = inbox / "unknown.part"
        save(other / "secret", {})
        bad = self.root / "state/rejected/collect/abababab-1234-4111-8222-0123456789ab-snapshot-2026-12-01-1-1.ready"
        save(bad / "payload.json", {})
        now = datetime.now(timezone.utc)
        self.assertNotIn(partial, self.candidates(now))
        self.assertIn(partial, self.candidates(now + timedelta(days=8)))
        self.assertNotIn(bad, self.candidates(now + timedelta(days=8)))
        future = now + timedelta(days=15)
        self.assertIn(bad, self.candidates(future))
        self.assertNotIn(other, self.candidates(future))
        (partial / "payload.json").symlink_to(self.issue)
        self.assertNotIn(partial, self.candidates(future))
        (partial / "payload.json").unlink()
        retention.run(self.root, self.manifest(), future, apply=True)
        self.assertFalse(partial.exists() or bad.exists())
        self.assertTrue(other.is_dir())
        held, = (self.root / "state").glob("partial-*")
        self.assertTrue((held / "manifest.json").exists())
        retention.run(self.root, self.manifest(), future + timedelta(days=1), apply=True)
        self.assertFalse(held.exists())

    def test_replaced_file_and_retry(self):
        from unittest.mock import patch
        manifest = self.manifest()
        retention.run(self.root, manifest, NOW, apply=False)
        self.assertTrue(self.old.exists())
        real = retention.plan

        def replace(*args):
            result = real(*args)
            self.old.unlink()
            self.old.symlink_to(self.issue)
            return result

        with patch.object(retention, "plan", replace):
            retention.run(self.root, manifest, NOW, apply=True)
        self.assertTrue(self.old.is_symlink())
        self.old.unlink()
        self.snapshot("2026-12-11")
        with patch.object(Path, "unlink", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                retention.run(self.root, manifest, NOW, apply=True)
        self.assertTrue(self.old.is_file())
        for _ in range(2):
            retention.run(self.root, manifest, NOW, apply=True)
        self.assertFalse(self.old.exists())
        self.assertTrue(self.recent.is_file())
        self.assertEqual(sha256(self.issue.read_bytes()).hexdigest(), self.sha)

    def test_backup_gates(self):
        import archive
        from unittest.mock import patch
        settings = dict(AI_WEEKLY_HOME=str(self.root), AI_WEEKLY_ENV="production",
                        AI_WEEKLY_BACKUP_DIR=str(self.root / "backups"), AI_WEEKLY_RETENTION="apply")
        with patch.dict("os.environ", settings), patch.object(archive, "PRODUCTION", self.root), \
                patch.object(retention, "run") as run:
            archive.backup(True)
            run.assert_not_called()
            with patch.object(archive, "checked_extract", side_effect=ValueError):
                with self.assertRaises(ValueError):
                    archive.backup(False)
            run.assert_not_called()
            archive.backup(False)
            run.assert_called_once()
            archive.backup(False)
            run.assert_called_once()
        self.assertTrue(self.old.exists())

    def test_only_backup_pending(self):
        manifest = self.manifest()
        manifest["files"].append(dict(name="state/pending.json", sha256="0" * 64))
        self.assertEqual(retention.plan(self.root, manifest, NOW), [])

    def test_hardlinks(self):
        import os
        os.link(self.old, self.root / "old-copy")
        self.assertNotIn(self.old, self.candidates())

    def test_reversed_windows(self):
        other = save(self.issue.with_name("002.json"), dict(number=2, startDate="2026-12-01T00:00:00Z",
                                                            endDate="2026-12-09T00:00:00Z"))
        digest = save(self.current / "release.json", dict(issueNumber=2, codeVersion="a"*40,
                      files=[dict(file="001.json", sha256=self.sha), dict(file="002.json", sha256=other)]))
        self.current = self.current.rename(self.current.with_name("2-" + digest[:20]))
        self.pointer.unlink()
        self.pointer.symlink_to(self.current / "ai-news-digest")
        manifest = dict(self.manifest(), release=2)
        self.assertEqual(retention.plan(self.root, manifest, NOW), [])

    def test_unknown_nested_content_and_replacement(self):
        previous = self.release("b")
        oldest = self.release("c")
        save(self.root / "state/previous-release.json", dict(current=self.current.name, previous=previous.name))
        item = next(c for c in retention.plan(self.root, self.manifest(), NOW) if c.path == oldest)
        save(oldest / "ai-news-digest/notes.txt", "unrelated")
        self.assertNotIn(oldest, self.candidates())
        self.assertFalse(retention.discard(self.root, item, {}, NOW))
        self.assertTrue(oldest.exists())
