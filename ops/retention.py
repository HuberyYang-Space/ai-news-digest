"""仅在生产日备份校验成功后，按已公开刊期回收可再生文件。"""

from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import re
from zoneinfo import ZoneInfo

CST = ZoneInfo("Asia/Shanghai")
VERSION = re.compile(r"[1-9]\d*-[0-9a-f]{20}")


@dataclass(frozen=True)
class Candidate:
    kind: str
    path: Path
    identity: tuple
    size: int


def stamp(path):
    st = path.lstat()
    return st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size


def safe(root, path):
    return (path.resolve() == path and path.is_relative_to(root)
            and path.stat().st_dev == root.stat().st_dev)


def read(path):
    return json.loads(path.read_bytes())


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def local(value):
    time = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if time.tzinfo is None:
        raise ValueError("Missing timezone")
    return time.astimezone(CST)


def release_ok(root, path, issues):
    if not VERSION.fullmatch(path.name) or not safe(root, path):
        return False
    manifest = path / "release.json"
    index = path / "ai-news-digest/index.html"
    if not all(p.is_file() and safe(root, p) for p in (manifest, index)):
        return False
    info = read(manifest)
    number = info["issueNumber"]
    files = {item["file"]: item["sha256"] for item in info["files"]}
    return (path.name == f"{number}-{digest(manifest)[:20]}"
            and len(files) == len(info["files"])
            and files == {k: v for k, v in issues.items() if int(k[:-5]) <= number}
            and f"{number:03d}.json" in files)


def versions(root, current, issues):
    record = root / "state/previous-release.json"
    if not record.is_file() or not safe(root, record):
        return
    pair = read(record)
    previous = pair.get("previous", "")
    if pair.get("current") != current.name or not VERSION.fullmatch(previous) or previous == current.name:
        return
    if not release_ok(root, current.parent / previous, issues):
        return
    for path in current.parent.iterdir():
        if path.name not in (current.name, previous) and release_ok(root, path, issues):
            if {p.name for p in path.iterdir()} != {"release.json", "ai-news-digest"}:
                continue
            entries = list(path.rglob("*"))
            if all(safe(root, p) and (p.is_file() or p.is_dir()) for p in entries):
                yield Candidate("release", path, stamp(path), sum(p.stat().st_size for p in entries if p.is_file()))


def active_release(root):
    pointer = root / "web/ai-news-digest"
    target = pointer.resolve(strict=True)
    if (not pointer.is_symlink() or target.parent.parent != root / "releases"
            or target.name != "ai-news-digest" or pointer.readlink() != target):
        raise ValueError("Unexpected publication pointer")
    return target.parent


def plan(root, manifest, now):
    pending = root / "state/pending.json"
    if pending.exists() or pending.is_symlink() or manifest.get("environment") != "production":
        print("[retention] skipped: pending or unverified backup")
        return []
    current = active_release(root)
    hashes = {f["name"]: f["sha256"] for f in manifest["files"]}
    issues = {}
    windows = []
    for path in (root / "data/issues").glob("*.json"):
        if not re.fullmatch(r"\d{3,}\.json", path.name) or not safe(root, path):
            raise ValueError("Unexpected issue path")
        issue = read(path)
        if issue.get("number") != int(path.stem):
            print("[retention] skipped: invalid issue")
            return []
        issues[path.name] = digest(path)
        windows.append((local(issue["startDate"]), local(issue["endDate"])))
    active = current / "release.json"
    if (not issues or not release_ok(root, current, issues)
            or hashes.get("release.json") != digest(active)
            or read(active)["issueNumber"] != manifest["release"]
            or manifest["release"] != max(int(name[:-5]) for name in issues)
            or any(hashes.get("data/issues/" + k) != v for k, v in issues.items())
            or any(start > end or end > now for start, end in windows)):
        print("[retention] skipped: release mismatch")
        return []
    # 与 readSnapshotItems 的前一天缓冲一致，漏刊时必须保留整个未选稿窗口。
    cutoff = min(now.astimezone(CST).date() - timedelta(days=13),
                 max(end for _, end in windows).date() - timedelta(days=1))
    candidates = []
    for path in sorted((root / "data/snapshots").glob("*.json")):
        if (path.stem >= cutoff.isoformat() or not safe(root, path) or not path.is_file()
                or hashes.get("data/snapshots/" + path.name) != digest(path)):
            continue
        captured = local(read(path)["collectedAt"])
        if captured.date().isoformat() == path.stem and any(start < captured <= end for start, end in windows):
            candidates.append(Candidate("snapshot", path, stamp(path), path.stat().st_size))
    candidates.extend(versions(root, current, issues))
    return candidates
