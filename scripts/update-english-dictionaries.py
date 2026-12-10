#!/usr/bin/env python3
"""Refresh the vendored English packs from a pinned official ESDB release.

Run `pnpm run update:dictionaries` to import, or add `--check` to compare
against the release without writing. For a new release, review the asset
list and notices and update VERSION and both ZIP hashes from GitHub's
release metadata before running the importer. Never use `latest` here.
"""

import argparse
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import BadZipFile, ZipFile

VERSION = "2026.02.25"
RELEASE_URL = f"https://github.com/en-wl/wordlist/releases/download/rel-{VERSION}"
# Digests published at https://api.github.com/repos/en-wl/wordlist/releases/tags/rel-2026.02.25
ZIP_SHA256 = {
    "en_US": "ac8e73310e951d88c52c2cf2ba54ceaca34f8486a81630ac8a75dc5f931179f9",
    "en_GB-ise": "d6fbb91ae7824c52fb02f74d7bc2cd9092f130faec60f42326a59437fa7247a3",
}
DESTINATION = Path(__file__).resolve().parents[1] / "assets" / "dictionaries"
MAX_ZIP_BYTES = 1_000_000
MAX_MEMBER_BYTES = 2_000_000


def read_pack(pack: str, archive: bytes) -> dict[str, bytes]:
    names = {f"{pack}.aff", f"{pack}.dic", f"README_{pack}.txt"}
    with ZipFile(BytesIO(archive)) as zipped:
        members = zipped.infolist()
        if len(members) != len(names) or {m.orig_filename for m in members} != names:
            raise ValueError(f"{pack}: unexpected or duplicate ZIP members")
        files = {}
        for member in members:
            # Never extract archive paths or metadata onto the filesystem.
            if (member.create_system != 3
                    or not stat.S_ISREG(member.external_attr >> 16)
                    or not 0 < member.file_size <= MAX_MEMBER_BYTES):
                raise ValueError(f"{pack}: invalid ZIP member: {member.filename}")
            with zipped.open(member) as source:
                data = source.read(MAX_MEMBER_BYTES + 1)
            if len(data) != member.file_size:
                raise ValueError(f"{pack}: ZIP member size mismatch: {member.filename}")
            data.decode("utf-8", errors="strict")
            files[member.filename] = data
    if b"SET UTF-8" not in files[f"{pack}.aff"].splitlines():
        raise ValueError(f"{pack}: expected a UTF-8 Hunspell pack")
    return files


def download_pack(pack: str, digest: str) -> dict[str, bytes]:
    asset = f"hunspell-{pack}-{VERSION}.zip"
    with urlopen(f"{RELEASE_URL}/{asset}", timeout=30) as response:
        archive = response.read(MAX_ZIP_BYTES + 1)
    if len(archive) > MAX_ZIP_BYTES or sha256(archive).hexdigest() != digest:
        raise ValueError(f"{asset}: download too large or SHA-256 mismatch")
    return read_pack(pack, archive)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="compare with upstream without writing")
    args = parser.parse_args()

    # Validate all inputs before making any changes. Preserve upstream bytes.
    files = {}
    for pack, digest in ZIP_SHA256.items():
        files.update(download_pack(pack, digest))
    changed = {
        name: data for name, data in files.items()
        if not (DESTINATION / name).is_file() or (DESTINATION / name).read_bytes() != data
    }
    if changed and args.check:
        print(f"Missing or different vendored files: {', '.join(sorted(changed))}", file=sys.stderr)
        return 1
    if changed:
        DESTINATION.mkdir(parents=True, exist_ok=True)
        # Stage all writes first, then replace each file atomically.
        with TemporaryDirectory(dir=DESTINATION) as staging:
            for name, data in changed.items():
                (Path(staging) / name).write_bytes(data)
            for name in changed:
                (Path(staging) / name).replace(DESTINATION / name)
    print(f"Verified {len(files)} vendored files against ESDB rel-{VERSION} ({len(changed)} updated).")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, BadZipFile) as error:
        sys.exit(f"English dictionary update failed: {error}")
