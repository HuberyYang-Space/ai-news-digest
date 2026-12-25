"""仅在生产日备份校验成功后，按已公开刊期回收可再生文件。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import re
from time import monotonic
from uuid import uuid4
from zoneinfo import ZoneInfo

CST = ZoneInfo("Asia/Shanghai")
VERSION = re.compile(r"[1-9]\d*-[0-9a-f]{20}")


@dataclass(frozen=True)
class Candidate:
    kind: str
    path: Path
    identity: tuple
    size: int
    peer: Path | None = None


def stamp(path):
    st = path.lstat()
    return st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size


def safe(root, path):
    return (path.resolve() == path and path.is_relative_to(root)
            and path.stat().st_dev == root.stat().st_dev
            and (path.is_dir() or path.stat().st_nlink == 1))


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


def inventory(root, path):
    # 站点只有预渲染页面、打包资源和随源码发布的 public 文件。
    public = Path(__file__).resolve().parents[1] / "public"
    entries = {}
    site = path / "ai-news-digest"
    for p in path.rglob("*"):
        if not safe(root, p):
            return None
        if p != path / "release.json":
            if not p.is_relative_to(site):
                return None
            name = p.relative_to(site).as_posix()
            if p.is_dir():
                if not re.fullmatch(r"\.|\.vite|assets|pwa|issues(?:/\d+)?", name):
                    return None
            elif not (re.fullmatch(r"(?:issues/(?:\d+/)?)?index\.html|\.vite/ssr-manifest\.json|assets/[\w-]+-[\w-]{8}\.(js|css)", name)
                      or (public / name).is_file()):
                return None
        if not (p.is_dir() or p.is_file()):
            return None
        entries[p] = stamp(p)
    return entries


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
            entries = inventory(root, path)
            if entries:
                size = sum(v[3] for p, v in entries.items() if p.is_file())
                yield Candidate("release", path, (stamp(path), entries), size)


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
    if "state/pending.json" in hashes:
        print("[retention] skipped: pending in backup")
        return []
    issues = {}
    windows = {}
    for path in (root / "data/issues").glob("*.json"):
        if not re.fullmatch(r"\d{3,}\.json", path.name) or not safe(root, path):
            raise ValueError("Unexpected issue path")
        issue = read(path)
        if issue.get("number") != int(path.stem):
            print("[retention] skipped: invalid issue")
            return []
        issues[path.name] = digest(path)
        windows[issue["number"]] = local(issue["startDate"]), local(issue["endDate"])
    active = current / "release.json"
    ends = [windows[n][1] for n in sorted(windows)]
    if (not issues or not release_ok(root, current, issues)
            or hashes.get("release.json") != digest(active)
            or read(active)["issueNumber"] != manifest["release"]
            or manifest["release"] != max(int(name[:-5]) for name in issues)
            or any(hashes.get("data/issues/" + k) != v for k, v in issues.items())
            or ends != sorted(ends) or any(start > end or end > now for start, end in windows.values())):
        print("[retention] skipped: release mismatch")
        return []
    # 与 readSnapshotItems 的前一天缓冲一致，漏刊时必须保留整个未选稿窗口。
    cutoff = min(now.astimezone(CST).date() - timedelta(days=13),
                 windows[manifest["release"]][1].date() - timedelta(days=1))
    candidates = []
    for path in sorted((root / "data/snapshots").glob("*.json")):
        if (path.stem >= cutoff.isoformat() or not safe(root, path) or not path.is_file()
                or hashes.get("data/snapshots/" + path.name) != digest(path)):
            continue
        captured = local(read(path)["collectedAt"])
        if captured.date().isoformat() == path.stem and any(start < captured <= end for start, end in windows.values()):
            candidates.append(Candidate("snapshot", path, stamp(path), path.stat().st_size))
    candidates.extend(versions(root, current, issues))
    candidates.extend(exchange(root, now))
    return candidates


IDS = {
    "collect": re.compile(r"snapshot-\d{4}-\d{2}-\d{2}-\d+-\d+"),
    "translate": re.compile(r"(?:claim|result)-\d+-[a-f0-9]{12}-\d+-\d+-\d+"),
}


def packet(root, path, cutoff):
    if not path.is_dir() or not safe(root, path) or path.stat().st_ctime > cutoff:
        return None
    children = {}
    for child in path.iterdir():
        if (child.name not in ("manifest.json", "payload.json") or not safe(root, child)
                or not child.is_file() or child.stat().st_ctime > cutoff):
            return None
        children[child.name] = stamp(child)
    return children


def inflight(root, role, name):
    return any(p.exists() or p.is_symlink() for p in (
        root / "state/intake" / role / (name + ".ready"),
        root / "exchange/production" / role / "inbox" / (name + ".ready"),
        root / "exchange/production" / role / "inbox" / (name + ".part"),
    ))


def exchange(root, now):
    cutoff = (now - timedelta(days=14)).timestamp()
    # 等下一次日备份再清除已移入私有区的半包，避开仍持有文件句柄的上传进程。
    for path in (root / "state").glob("partial-*"):
        if re.fullmatch(r"partial-[0-9a-f]{32}", path.name):
            files = packet(root, path, (now - timedelta(hours=12)).timestamp())
            if files is not None:
                yield Candidate("held", path, (stamp(path), files), sum(s[3] for s in files.values()))
    for role, pattern in IDS.items():
        shared = root / "exchange/production" / role
        for path in (root / "state/receipts" / role).glob("*.json"):
            if not pattern.fullmatch(path.stem) or inflight(root, role, path.stem):
                continue
            peer = shared / "receipts" / path.name
            if not all(p.is_file() and safe(root, p) and p.stat().st_ctime <= cutoff for p in (path, peer)):
                continue
            receipt = read(path)
            if (receipt.get("transferId") == path.stem and receipt.get("status") in ("accepted", "duplicate", "rejected")
                    and digest(path) == digest(peer)):
                yield Candidate("receipt", path, (stamp(path), stamp(peer)),
                                path.stat().st_size + peer.stat().st_size, peer)

        for kind, folder, suffix in (("partial", shared / "inbox", ".part"),
                                     ("rejected", root / "state/rejected" / role, ".ready")):
            for path in folder.glob("*" + suffix):
                name = path.stem
                if kind == "rejected":
                    if not re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}-.+", name):
                        continue
                    name = name[37:]
                if not pattern.fullmatch(name):
                    continue
                age = 7 if kind == "partial" else 14
                children = packet(root, path, (now - timedelta(days=age)).timestamp())
                if children is not None:
                    yield Candidate(kind, path, (stamp(path), children), 0 if kind == "partial" else sum(s[3] for s in children.values()))


def discard(root, item, manifest, now):
    path = item.path
    if not path.exists() or not safe(root, path):
        return False
    if item.kind == "snapshot":
        if stamp(path) != item.identity or digest(path) != manifest[path.relative_to(root).as_posix()]:
            return False
        path.unlink()
    elif item.kind == "receipt":
        peer = item.peer
        if (not peer.is_file() or not safe(root, peer) or (stamp(path), stamp(peer)) != item.identity
                or inflight(root, path.parent.name, path.stem)):
            return False
        peer.unlink()
        path.unlink()
    elif item.kind == "release":
        pair = read(root / "state/previous-release.json")
        if (pair.get("current") != active_release(root).name or path.name in pair.values()
                or (stamp(path), inventory(root, path)) != item.identity):
            return False
        for entry in sorted(item.identity[1], reverse=True):
            if entry.is_dir():
                entry.rmdir()
            else:
                entry.unlink()
        path.rmdir()
    else:
        original, children = item.identity
        if stamp(path) != original or packet(root, path, now.timestamp()) != children:
            return False
        if item.kind == "partial":
            # 上传账号不持有写锁，先移出可写区，重新核对目录和文件身份。
            private = root / "state" / ("partial-" + uuid4().hex)
            path.rename(private)
            path = private
            if (not safe(root, path) or stamp(path)[:2] != original[:2]
                    or packet(root, path, float("inf")) != children):
                raise ValueError("Changed partial upload retained for inspection")
            return True
        for name in children:
            (path / name).unlink()
        path.rmdir()
    return True


def run(root, manifest, now, *, apply=False):
    started = monotonic()
    if not all(safe(root, root / folder) for folder in ("state", "data", "web", "releases")):
        raise ValueError("Invalid retention root")
    current = active_release(root)
    candidates = plan(root, manifest, now)
    total = sum(item.size for item in candidates)
    mode = "apply" if apply else "preview"
    print(f"[retention] {mode} candidates={len(candidates)} bytes={total}")
    if not apply:
        for item in candidates:
            print(item.kind, item.path.relative_to(root), item.size)
        return
    hashes = {entry["name"]: entry["sha256"] for entry in manifest["files"]}
    removed = freed = held = 0
    pending = root / "state/pending.json"
    for item in candidates:
        if monotonic() - started > 15 or pending.exists() or pending.is_symlink() or active_release(root) != current:
            break
        if discard(root, item, hashes, now):
            held += item.kind == "partial"
            removed += 1
            freed += item.size
    print(f"[retention] removed={removed-held} held={held} bytes={freed} skipped={len(candidates)-removed} elapsed={monotonic()-started:.3f}s")
