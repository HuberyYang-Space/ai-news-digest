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
