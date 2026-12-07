"""Lexical path normalization for paths inside an OKF bundle."""

from __future__ import annotations

from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlparse


def normalize_bundle_path(source_relative_path: str, target_path: str) -> str | None:
    """Return a normalized bundle-relative path, or None if it escapes the root.

    A leading slash is bundle-root-relative. No filesystem lookup or root
    resolution occurs, so callers may pass relative or unresolved bundle roots.
    """
    target = unquote(target_path).replace("\\", "/")
    parts = [] if target.startswith("/") else list(PurePosixPath(source_relative_path).parent.parts)
    for part in PurePosixPath(target).parts:
        if part in {"", ".", "/"}:
            continue
        if part == "..":
            if not parts:
                return None
            parts.pop()
        else:
            parts.append(part)
    return "/".join(parts)


def resolve_path(source_relative_path: str, value: str) -> tuple[str | None, bool]:
    """Resolve URI references lexically, returning (relative_path, external)."""
    parsed = urlparse(unquote(value))
    if parsed.scheme:
        return None, True
    return normalize_bundle_path(source_relative_path, parsed.path), False


def case_sensitive_is_file(root: Path, relative_path: str, cache: "CaseSensitivePathCache | None" = None) -> bool:
    """Return True only if ``relative_path`` exists under ``root`` with exactly
    this casing (spec §6: path matching is case-sensitive).

    ``Path.is_file()`` alone is case-insensitive on Windows, so ``TARGET.md``
    would resolve to ``target.md`` there. Walk each component against the real
    directory listing and require an exact match.

    Pass a ``CaseSensitivePathCache`` (one per verify_sources/computations
    run) to reuse directory listings and per-path results within that run
    instead of re-reading the filesystem for every check.
    """
    if cache is not None:
        return cache.is_file(relative_path)
    return _case_sensitive_is_file_uncached(root, relative_path)


def _case_sensitive_is_file_uncached(root: Path, relative_path: str) -> bool:
    current = root
    for part in PurePosixPath(relative_path).parts:
        if part in {"", "."}:
            continue
        try:
            names = {entry.name for entry in current.iterdir()}
        except OSError:
            return False
        if part not in names:
            return False
        current = current / part
    return current.is_file()


class CaseSensitivePathCache:
    """Per-run cache for :func:`case_sensitive_is_file`.

    Caches both the directory listings read while walking a path and the
    final True/False result for each resolved absolute path, so a run that
    checks many paths under the same directories (verify_sources,
    computations) re-reads each directory at most once. Scoped to a single
    run on purpose: the cache is not shared across runs, so a changed
    filesystem is never masked by a stale listing.
    """

    def __init__(self, root: Path):
        self.root = root
        self._listings: dict[Path, frozenset[str] | None] = {}
        self._results: dict[str, bool] = {}

    def _listing(self, directory: Path) -> frozenset[str] | None:
        if directory not in self._listings:
            try:
                self._listings[directory] = frozenset(entry.name for entry in directory.iterdir())
            except OSError:
                self._listings[directory] = None
        return self._listings[directory]

    def is_file(self, relative_path: str) -> bool:
        if relative_path in self._results:
            return self._results[relative_path]
        current = self.root
        result = True
        for part in PurePosixPath(relative_path).parts:
            if part in {"", "."}:
                continue
            names = self._listing(current)
            if names is None or part not in names:
                result = False
                break
            current = current / part
        else:
            result = current.is_file()
        self._results[relative_path] = result
        return result
