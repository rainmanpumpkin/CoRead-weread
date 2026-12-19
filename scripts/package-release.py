#!/usr/bin/env python3
"""Build the CoRead source tar and unpacked-extension ZIP from a Git commit."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile
import tempfile
import zipfile


EXTENSION_FILES = (
    "characters.js", "content.js", "manifest.json", "page_hook.js",
    "service_worker.js", "sidebar.html", "sidebar.js",
)
EXTENSION_KEY_SHA256 = "6ad35def0495c3d30c540ec54a5ca78284326f85008d81eb658a3ff1adb20137"
TOPICS_TEMPLATE = "agent/open_topics.md"
TOPICS_SHA256 = "9c8fd154ba8a8d041560ec5d7cdd19e5f3986c5048b302e5bbbc57ce4e67e654"
EMPTY_PLACEHOLDERS = {"receiver/books/.gitkeep", "receiver/inbox/.gitkeep"}
EXTENSION_PATHS = {f"extension/{name}": name for name in EXTENSION_FILES}
SOURCE_FILES = EMPTY_PLACEHOLDERS | EXTENSION_PATHS.keys() | {
    ".gitignore", "README.md", "INVARIANTS.md", "HISTORICAL-FIXES.md",
    "LIFECYCLE-REVIEW.md", "ROLEPLAY-REVIEW.md", "LICENSE", "LICENSE.md", "NOTICE", "NOTICE.md",
    "agent/.env.example", "agent/AGENT.md", "agent/package.json", TOPICS_TEMPLATE,
    "benchmarks/README.md", "benchmarks/RESULTS.md", "benchmarks/STORE-REVIEW.md",
    "benchmarks/matched-summary.json",
    "benchmarks/first-reply/README.md", "benchmarks/first-reply/keys.json",
    "benchmarks/first-reply/passages.json", "benchmarks/first-reply/pilot.mjs",
    "benchmarks/first-reply/review.mjs",
    "receiver/package.json", "scripts/README.md", "scripts/package-release.py",
}
SOURCE_SUFFIXES = {
    "agent": (".js",), "agent/scripts": (".js",), "benchmarks": (".mjs",),
    "extension": (".js", ".mjs"), "receiver": (".js",),
    "receiver/scripts": (".js",), "shared": (".js",),
}


def git(*args):
    return subprocess.check_output(
        ["git", "-c", "tar.umask=0022", "-c", f"core.attributesFile={os.devnull}", *args],
        cwd=Path(__file__).resolve().parent.parent,
        env={**os.environ, "GIT_ATTR_NOSYSTEM": "1", "GIT_NO_REPLACE_OBJECTS": "1"},
    )


def source_blobs(commit):
    blobs = {}
    for record in git("ls-tree", "-r", "-z", commit).split(b"\0")[:-1]:
        metadata, name = record.decode("utf-8").split("\t", 1)
        mode, _, oid = metadata.split()
        path = PurePosixPath(name)
        source_code = (
            path.suffix in SOURCE_SUFFIXES.get(path.parent.as_posix(), ())
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", path.name)
        )
        if mode not in {"100644", "100755"} or not (name in SOURCE_FILES or source_code):
            raise ValueError(f"unapproved source path or mode: {name!r}")
        blobs[name] = oid
    required = {TOPICS_TEMPLATE, *EXTENSION_PATHS}
    if missing := required.difference(blobs):
        raise ValueError(f"missing required source files: {', '.join(sorted(missing))}")
    return blobs


def read_extension(source_tar, prefix, blobs):
    object_format = git("rev-parse", "--show-object-format").decode("ascii").strip()
    extension = {}
    with tarfile.open(source_tar, "r:") as archive:
        for member in archive:
            if member.isdir():
                continue
            path = member.name.removeprefix(prefix)
            if not member.name.startswith(prefix) or not member.isfile() or path not in blobs:
                raise ValueError(f"unexpected tar entry: {member.name!r}")
            with archive.extractfile(member) as file:
                data = file.read()
            blob = hashlib.new(object_format, f"blob {len(data)}\0".encode("ascii") + data)
            if blob.hexdigest() != blobs.pop(path):
                raise ValueError(f"tar entry differs from Git blob: {path!r}")
            if path == TOPICS_TEMPLATE and hashlib.sha256(data).hexdigest() != TOPICS_SHA256:
                raise ValueError(f"{TOPICS_TEMPLATE} differs from the empty release template")
            if path in EMPTY_PLACEHOLDERS and data:
                raise ValueError(f"nonempty runtime placeholder: {path!r}")
            if path in EXTENSION_PATHS:
                extension[EXTENSION_PATHS[path]] = data
    if blobs:
        raise ValueError(f"tar omitted Git blobs: {', '.join(sorted(blobs))}")
    return extension


def package(commit, directory):
    prefix = f"CoRead-{commit}/"
    source_tar = directory / f"CoRead-{commit}.tar"
    extension_zip = directory / f"CoRead-extension-{commit}.zip"
    blobs = source_blobs(commit)
    # The commit object fixes the tar timestamp and records provenance in the PAX header.
    source_tar.write_bytes(git("archive", "--format=tar", f"--prefix={prefix}", commit))
    extension = read_extension(source_tar, prefix, blobs)

    manifest = json.loads(extension["manifest.json"])
    key = base64.b64decode(manifest["key"], validate=True)
    key_digest = hashlib.sha256(key).hexdigest()
    if key_digest != EXTENSION_KEY_SHA256:
        raise ValueError("extension manifest key changed")
    extension_id = key_digest[:32].translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))

    # Stored entries avoid output differences between compression libraries.
    with zipfile.ZipFile(extension_zip, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in sorted(EXTENSION_FILES):
            entry = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            entry.create_system = 3  # Unix file mode, even when building elsewhere.
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, extension[name])

    metadata = {
        "source_commit": commit,
        "extension_version": manifest["version"],
        "extension_id": extension_id,
    }
    (directory / "release.json").write_bytes((json.dumps(metadata, indent=2) + "\n").encode("utf-8"))
    checksums = "".join(
        f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
        for path in (source_tar, extension_zip)
    )
    (directory / "SHA256SUMS").write_bytes(checksums.encode("ascii"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ref", help="Git ref or commit to package")
    parser.add_argument("output", type=Path, help="new output directory outside the checkout")
    args = parser.parse_args()

    try:
        checkout = Path(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve()
        output = args.output.parent.resolve() / args.output.name
        if output.is_relative_to(checkout) or output.exists() or output.is_symlink():
            raise ValueError("output must be a new directory outside the checkout")
        commit = git("rev-parse", "--verify", "--end-of-options", f"{args.ref}^{{commit}}")
        commit = commit.decode("ascii").strip()
        with tempfile.TemporaryDirectory(dir=output.parent, prefix=".coread-package-") as scratch:
            bundle = Path(scratch) / "bundle"
            bundle.mkdir(mode=0o700)
            package(commit, bundle)
            bundle.rename(output)
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"Packaging failed: {error}\n")
    print(output)


if __name__ == "__main__":
    main()
