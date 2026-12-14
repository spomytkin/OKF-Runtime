#!/usr/bin/env python3
"""Fail if the project version disagrees across its sources of truth.

Checked: pyproject.toml, SKILL.md frontmatter, .claude-plugin/plugin.json,
.claude-plugin/marketplace.json, node/package.json (the Node port versions in
lockstep with the Python package), and CHANGELOG.md (the top released heading,
or — while the top section is Unreleased — a statement of the current version
inside that section). With --tag vX.Y.Z (CI passes the git tag on tag pushes)
the tag must match too.

Stdlib only, Python 3.10+.
"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION_RE = r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?"


def pyproject_version() -> str:
    text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    match = re.search(rf'^version\s*=\s*"({VERSION_RE})"', text, re.MULTILINE)
    if not match:
        raise SystemExit("check_versions: no version found in pyproject.toml")
    return match.group(1)


def skill_version() -> str:
    text = (ROOT / "SKILL.md").read_text(encoding="utf-8")
    frontmatter = re.match(r"^---\n(.*?)\n---", text, re.DOTALL)
    if not frontmatter:
        raise SystemExit("check_versions: SKILL.md has no YAML frontmatter")
    match = re.search(rf"^version:\s*({VERSION_RE})\s*$", frontmatter.group(1), re.MULTILINE)
    if not match:
        raise SystemExit("check_versions: no version in SKILL.md frontmatter")
    return match.group(1)


def plugin_versions() -> dict:
    found = {}
    plugin = json.loads((ROOT / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    found[".claude-plugin/plugin.json"] = plugin["version"]
    marketplace = json.loads(
        (ROOT / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8")
    )
    for entry in marketplace["plugins"]:
        if "version" in entry:
            found[f".claude-plugin/marketplace.json[{entry['name']}]"] = entry["version"]
    return found


def node_package_version() -> str:
    path = ROOT / "node" / "package.json"
    if not path.is_file():
        raise SystemExit("check_versions: node/package.json is missing")
    package = json.loads(path.read_text(encoding="utf-8"))
    version = package.get("version")
    if not version:
        raise SystemExit("check_versions: no version in node/package.json")
    return version


def changelog_version(expected: str) -> str:
    text = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    headings = list(re.finditer(r"^##\s+(.+)$", text, re.MULTILINE))
    if not headings:
        raise SystemExit("check_versions: CHANGELOG.md has no ## headings")
    top = headings[0].group(1).strip()
    released = re.match(rf"\[?v?({VERSION_RE})\]?", top)
    if released:
        return released.group(1)
    if top.lower().startswith("unreleased"):
        section_end = headings[1].start() if len(headings) > 1 else len(text)
        section = text[headings[0].end():section_end]
        if expected in section:
            return expected
        raise SystemExit(
            "check_versions: CHANGELOG.md Unreleased section does not state "
            f"the current version {expected}"
        )
    raise SystemExit(f"check_versions: unrecognized CHANGELOG.md top heading {top!r}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="git tag to check, e.g. v0.3.0 (CI tag pushes)")
    args = parser.parse_args()

    expected = pyproject_version()
    found = {
        "pyproject.toml": expected,
        "SKILL.md": skill_version(),
        **plugin_versions(),
        "node/package.json": node_package_version(),
        "CHANGELOG.md": changelog_version(expected),
    }
    if args.tag:
        found[f"git tag {args.tag}"] = args.tag.removeprefix("v")

    mismatches = {src: ver for src, ver in found.items() if ver != expected}
    for source, version in found.items():
        mark = "ok " if version == expected else "BAD"
        print(f"[{mark}] {source}: {version}")
    if mismatches:
        print(f"check_versions: version mismatch, expected {expected} everywhere")
        return 1
    print(f"check_versions: all sources agree on {expected}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
