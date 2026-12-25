#!/usr/bin/env python3
"""导出与校验历史 JSON，备份及隔离恢复离线出刊数据。"""

import argparse
from datetime import datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

PRODUCTION = Path("/srv/ai-weekly")
SHA = re.compile(r"[0-9a-f]{40}")
DATA_FILE = re.compile(r"(snapshots/(\d{4}-\d{2}-\d{2})|issues/(\d{3,}))\.json")
RECEIPT = re.compile(r"state/receipts/translate/[a-z0-9][a-z0-9-]{0,159}\.json")
SHANGHAI = ZoneInfo("Asia/Shanghai")


def absolute_directory(value):
    path = Path(value)
    if not path.is_absolute() or path.resolve() == Path("/"):
        raise ValueError("An absolute working directory is required")
    return path


def server_root():
    home = absolute_directory(os.environ.get("AI_WEEKLY_HOME", "/srv/ai-weekly"))
    environment = os.environ.get("AI_WEEKLY_ENV")
    if environment not in ("stage", "production"):
        raise ValueError("AI_WEEKLY_ENV must be stage or production")
    return environment, home / "stage" if environment == "stage" else home


def data_metadata(relative, data):
    match = DATA_FILE.fullmatch(relative)
    parsed = json.loads(data)
    if not match or not isinstance(parsed, dict):
        raise ValueError(f"Invalid data file {relative}")
    date, issue = match.groups()[1:]
    if date:
        datetime.strptime(date, "%Y-%m-%d")
        if not isinstance(parsed.get("items"), list) or not isinstance(parsed.get("errors"), list):
            raise ValueError(f"Invalid snapshot schema {relative}")
        # 历史手动补跑的文件名是旧流程的正式归档日期。
        datetime.fromisoformat(parsed["collectedAt"].replace("Z", "+00:00"))
    else:
        number = int(issue)
        if number < 1 or issue != str(number).zfill(3) or parsed.get("number") != number:
            raise ValueError(f"Invalid issue number {relative}")
        timestamps = [datetime.fromisoformat(parsed[key].replace("Z", "+00:00"))
                      for key in ("startDate", "endDate", "publishedAt")]
        if timestamps[0] > timestamps[1] or not parsed.get("sections"):
            raise ValueError(f"Invalid issue window or sections {relative}")
    return {"name": relative, "size": len(data), "sha256": sha256(data).hexdigest()}


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def read_json(path):
    return json.loads(path.read_bytes())


def atomic_copy(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".copy-", dir=path.parent) as work:
        temp = Path(work) / path.name
        with temp.open("wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)


def export_history(source, destination):
    if not SHA.fullmatch(source):
        raise ValueError("A pinned 40-character source SHA is required")
    if destination.exists() or destination.is_symlink():
        raise ValueError("The export destination must be new")
    with TemporaryDirectory(prefix=".history-", dir=destination.parent) as work:
        root = Path(work)
        files = []
        with (root / "archive.tar").open("wb") as output:
            subprocess.run(
                ["git", "archive", source, "content/snapshots", "content/issues"],
                stdout=output, check=True,
            )
        bundle = root / "bundle"
        with tarfile.open(root / "archive.tar") as archive:
            for member in archive:
                if member.isdir():
                    continue
                relative = member.name.removeprefix("content/")
                if not member.isfile() or not DATA_FILE.fullmatch(relative):
                    raise ValueError(f"Unexpected Git archive path {member.name}")
                data = archive.extractfile(member).read()
                files.append(data_metadata(relative, data))
                atomic_copy(bundle / relative, data)
        if not any(entry["name"].startswith("issues/") for entry in files):
            raise ValueError("No published issues in the source archive")
        (bundle / "manifest.json").write_bytes(encoded({
            "version": 1, "source": source, "files": sorted(files, key=lambda item: item["name"]),
        }))
        os.rename(bundle, destination)
    print(f"[history] {source}: exported {len(files)} files")


def import_history(source, bundle, final):
    _, root = server_root()
    if (root / "state/pending.json").exists():
        raise ValueError("Finish the pending issue before importing a historical baseline")
    manifest = read_json(bundle / "manifest.json")
    if not SHA.fullmatch(source) or manifest.get("version") != 1 or manifest.get("source") != source:
        raise ValueError("The export does not match the pinned source")
    names = set()
    replacements = []
    for entry in manifest["files"]:
        name = entry["name"]
        if name in names or not DATA_FILE.fullmatch(name):
            raise ValueError("Duplicate or unexpected history path")
        names.add(name)
        path = bundle / name
        if path.is_symlink() or not path.is_file() or data_metadata(name, path.read_bytes()) != entry:
            raise ValueError(f"History checksum mismatch {name}")
        target = root / "data" / name
        if target.exists() and target.read_bytes() != path.read_bytes():
            if not final:
                raise ValueError(f"Existing archive file differs: {name}")
            replacements.append(name)
    if not any(name.startswith("issues/") for name in names):
        raise ValueError("The history manifest has no published issues")
    actual = {path.relative_to(bundle).as_posix()
              for path in bundle.rglob("*.json") if path.is_file()}
    if actual != names | {"manifest.json"}:
        raise ValueError("The exported files differ from the history manifest")
    for name in sorted(names):
        target = root / "data" / name
        data = (bundle / name).read_bytes()
        if not target.exists() or target.read_bytes() != data:
            atomic_copy(target, data)
    atomic_copy(root / "state" / "imported-history.json", encoded(manifest))
    print(f"[history] {source}: verified {len(names)} files, replaced {len(replacements)} conflicting files")


def allowed_backup_path(name):
    return (name in ("release.json", "state/pending.json", "state/imported-history.json")
            or name.startswith("data/") and DATA_FILE.fullmatch(name.removeprefix("data/"))
            or RECEIPT.fullmatch(name))


def checked_extract(archive_path, manifest, destination):
    entries = {entry["name"]: entry for entry in manifest["files"]}
    if len(entries) != len(manifest["files"]) or "release.json" not in entries:
        raise ValueError("Invalid backup manifest")
    with tarfile.open(archive_path) as archive:
        seen = set()
        for member in archive:
            name = member.name
            if not member.isfile() or name in seen or name not in entries or not allowed_backup_path(name):
                raise ValueError("Unexpected path in backup")
            entry = entries[name]
            if member.size != entry["size"]:
                raise ValueError(f"Backup size mismatch {name}")
            data = archive.extractfile(member).read()
            if sha256(data).hexdigest() != entry["sha256"]:
                raise ValueError(f"Backup checksum mismatch {name}")
            seen.add(name)
            if destination:
                atomic_copy(destination / name, data)
        if seen != set(entries):
            raise ValueError("Backup files are missing")


def fingerprint(path):
    digest = sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def verify_published_files(active, entries):
    archived = {entry["name"]: entry["sha256"] for entry in entries}
    published = set()
    for entry in active["files"]:
        name = "issues/" + entry["file"]
        if name in published or not DATA_FILE.fullmatch(name):
            raise ValueError(f"Invalid path in the current release: {name}")
        published.add(name)
        if archived.get("data/" + name) != entry["sha256"]:
            raise ValueError(f"Published issue absent or changed in the backup: {name}")
    latest = f"issues/{active['issueNumber']:03d}.json"
    if latest not in published:
        raise ValueError("The current issue is missing from the release manifest")


def backup(cutover):
    environment, root = server_root()
    backup_root = absolute_directory(os.environ.get("AI_WEEKLY_BACKUP_DIR", "/var/backups/ai-weekly")) / environment
    backup_root.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(tz=SHANGHAI).strftime("%Y-%m-%d")
    target = backup_root / ("cutover-" + stamp if cutover else stamp)
    with TemporaryDirectory(prefix=".backup-", dir=backup_root) as work:
        temp = Path(work)
        files = {
            "release.json": (root / "web/ai-news-digest").resolve(strict=True).parent / "release.json",
        }
        active = read_json(files["release.json"])
        if not SHA.fullmatch(active.get("codeVersion", "")):
            raise ValueError("Invalid code SHA in the current release manifest")
        for subdir in ("snapshots", "issues"):
            for path in (root / "data" / subdir).glob("*.json"):
                relative = path.relative_to(root).as_posix()
                if allowed_backup_path(relative):
                    files[relative] = path
        imported = root / "state/imported-history.json"
        if imported.exists():
            files["state/imported-history.json"] = imported
        pending = root / "state/pending.json"
        if pending.exists() and not read_json(pending).get("probe"):
            files["state/pending.json"] = pending
            request = read_json(pending)["requestId"]
            for path in (root / "state/receipts/translate").glob("*.json"):
                if read_json(path).get("requestId") == request:
                    files[path.relative_to(root).as_posix()] = path

        archive_path = temp / "data.tar.gz"
        entries = []
        with tarfile.open(archive_path, "w:gz") as archive:
            for name, path in sorted(files.items()):
                if path.is_symlink() or not path.is_file():
                    raise ValueError(f"Expected regular backup input {name}")
                entries.append({"name": name, "size": path.stat().st_size, "sha256": fingerprint(path)})
                archive.add(path, arcname=name, recursive=False)
        manifest = {
            "version": 1, "environment": environment,
            "createdAt": datetime.now(tz=SHANGHAI).isoformat(),
            "release": active["issueNumber"], "codeSha": active["codeVersion"],
            "archiveSha256": fingerprint(archive_path), "files": entries,
        }
        verify_published_files(active, entries)
        checked_extract(archive_path, manifest, None)
        (temp / "manifest.json").write_bytes(encoded(manifest))
        if target.exists():
            existing = read_json(target / "manifest.json")
            archive = target / "data.tar.gz"
            if existing.get("archiveSha256") != fingerprint(archive):
                raise ValueError("The current day's backup failed verification")
            verified = Path(work) / "previous"
            checked_extract(archive, existing, verified)
            verify_published_files(read_json(verified / "release.json"), existing["files"])
            print(f"[backup] today's verified backup is already present: {target}")
            return
        os.rename(temp, target)
    dates = sorted((directory for directory in backup_root.iterdir()
                    if directory.is_dir() and re.fullmatch(r"\d{4}-\d{2}-\d{2}", directory.name)), reverse=True)
    for expired in dates[7:]:
        shutil.rmtree(expired)
    print(f"[backup] verified {len(files)} files in {target}")
    if environment == "production" and not cutover:
        mode = os.environ.get("AI_WEEKLY_RETENTION", "preview")
        if mode in ("apply", "preview"):
            import retention
            if mode == "apply" and root != PRODUCTION:
                raise ValueError("Unexpected production root")
            retention.run(root, manifest, datetime.now(tz=SHANGHAI), apply=mode == "apply")


def preview():
    import retention
    environment, root = server_root()
    if environment != "production":
        raise ValueError("Preview requires production layout")
    today = datetime.now(tz=SHANGHAI)
    folder = absolute_directory(os.environ.get("AI_WEEKLY_BACKUP_DIR", "/var/backups/ai-weekly"))
    target = folder / environment / today.date().isoformat()
    manifest = read_json(target / "manifest.json")
    archive = target / "data.tar.gz"
    if manifest["archiveSha256"] != fingerprint(archive):
        raise ValueError("Backup failed verification")
    checked_extract(archive, manifest, None)
    retention.run(root, manifest, today)


def restore(bundle, destination):
    manifest = read_json(bundle / "manifest.json")
    archive = bundle / "data.tar.gz"
    if manifest.get("version") != 1 or manifest.get("archiveSha256") != fingerprint(archive):
        raise ValueError("Backup archive checksum mismatch")
    if destination.exists() or destination.is_symlink():
        raise ValueError("Use a new isolated restore directory")
    with TemporaryDirectory(prefix=".restore-", dir=destination.parent) as work:
        checked_extract(archive, manifest, Path(work))
        release = read_json(Path(work) / "release.json")
        verify_published_files(release, manifest["files"])
        if release.get("codeVersion") != manifest["codeSha"] or release.get("issueNumber") != manifest["release"]:
            raise ValueError("Restored release metadata does not match")
        os.rename(work, destination)
    print(f"[restore] verified {len(manifest['files'])} files, release {manifest['release']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("export")
    export.add_argument("source")
    export.add_argument("destination", type=absolute_directory)
    ingest = commands.add_parser("import")
    ingest.add_argument("source")
    ingest.add_argument("bundle", type=absolute_directory)
    ingest.add_argument("--final", action="store_true")
    commands.add_parser("preview")
    make_backup = commands.add_parser("backup")
    make_backup.add_argument("--cutover", action="store_true")
    recovery = commands.add_parser("restore")
    recovery.add_argument("bundle", type=absolute_directory)
    recovery.add_argument("destination", type=absolute_directory)
    args = parser.parse_args()
    if args.command == "export":
        export_history(args.source, args.destination)
    elif args.command == "import":
        import_history(args.source, args.bundle, args.final)
    elif args.command == "preview":
        preview()
    elif args.command == "backup":
        backup(args.cutover)
    else:
        restore(args.bundle, args.destination)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
        raise SystemExit(str(error)) from error
