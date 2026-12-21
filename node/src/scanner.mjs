// Filesystem scanning and bundle discovery.
import fs from "node:fs";
import path from "node:path";
import { existsFs, isDirFs, pyOSError } from "./fsutil.mjs";
import { MarkdownFile } from "./models.mjs";
import {
  PyFileNotFoundError,
  PyNotADirectoryError,
  dict,
  pyCompare,
  pySorted,
} from "./py.mjs";
import { normalizeRoot, resolveFsPath } from "./paths.mjs";

export { normalizeRoot };

const EXCLUDED_DIRS = new Set(["__pycache__"]);

function isExcluded(relativeParts) {
  return relativeParts.some(
    (part) => EXCLUDED_DIRS.has(part) || part.startsWith("."),
  );
}

/** All markdown files below root, excluding runtime artifacts.
 * Mirrors Path.rglob("*.md"): symlinked directories are not descended
 * into, symlinked files are included (and later filtered when their
 * resolved path escapes the root). */
export function scanMarkdown(root) {
  const base = normalizeRoot(root);
  if (!existsFs(base)) {
    throw new PyFileNotFoundError(`Bundle root does not exist: ${base}`);
  }
  if (!isDirFs(base)) {
    throw new PyNotADirectoryError(`Bundle root is not a directory: ${base}`);
  }

  const found = [];
  const walk = (directory, relativeDir) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw pyOSError(error, directory);
    }
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
      }
      if (entry.name.endsWith(".md")) {
        found.push({ full, relative });
      }
    }
  };
  walk(base, "");

  // sorted(base.rglob("*.md")) sorts by full path string.
  found.sort((a, b) => pyCompare(a.full, b.full));

  const files = [];
  for (const { full, relative } of found) {
    if (isExcluded(relative.split("/"))) continue;
    const resolved = resolveFsPath(full);
    const relToBase = path.relative(base, resolved);
    if (relToBase.startsWith("..") || path.isAbsolute(relToBase)) continue;
    let stat;
    try {
      stat = fs.statSync(full, { bigint: true });
    } catch (error) {
      throw pyOSError(error, full);
    }
    // Match CPython's st_mtime float: seconds + nanoseconds * 1e-9
    // (dividing total nanoseconds by 1e9 can differ by 1 ulp).
    const mtime =
      Number(stat.mtimeNs / 1000000000n) +
      Number(stat.mtimeNs % 1000000000n) * 1e-9;
    files.push(new MarkdownFile(full, relative, mtime, Number(stat.size)));
  }
  return files;
}

export function maxMarkdownMtime(root) {
  // Newest markdown mtime below root, for cache freshness. A
  // readdir walk with excluded/hidden dirs pruned -- much cheaper
  // than scanMarkdown (which resolves every path) on large
  // bundles, where this runs on every loadOrRebuild call.
  // Symlinked dirs are not descended; symlinked files are stat'ed.
  const base = normalizeRoot(root);
  if (!existsFs(base)) {
    throw new PyFileNotFoundError(`Bundle root does not exist: ${base}`);
  }
  if (!isDirFs(base)) {
    throw new PyNotADirectoryError(`Bundle root is not a directory: ${base}`);
  }
  let newest = 0.0;
  const stack = [base];
  while (stack.length > 0) {
    const directory = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      throw pyOSError(error, directory);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          stack.push(path.join(directory, entry.name));
        }
      } else if (entry.name.endsWith(".md")) {
        let stat;
        try {
          stat = fs.statSync(path.join(directory, entry.name), { bigint: true });
        } catch (error) {
          throw pyOSError(error, path.join(directory, entry.name));
        }
        const mtime =
          Number(stat.mtimeNs / 1000000000n) +
          Number(stat.mtimeNs % 1000000000n) * 1e-9;
        if (mtime > newest) newest = mtime;
      }
    }
  }
  return newest;
}

export function discoverBundles(root) {
  const base = normalizeRoot(root);
  const bundles = [];

  const rootFiles = scanMarkdown(base);
  if (rootFiles.length > 0) {
    const bundle = dict();
    bundle.root = base;
    bundle.markdown_files = rootFiles.length;
    bundles.push(bundle);
  }

  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (error) {
    throw pyOSError(error, base);
  }
  const children = entries
    .filter(
      (entry) =>
        // Path.is_dir() follows symlinks.
        isDirFs(path.join(base, entry.name)) &&
        !EXCLUDED_DIRS.has(entry.name) &&
        !entry.name.startsWith("."),
    )
    .map((entry) => path.join(base, entry.name));
  for (const child of pySorted(children)) {
    const files = scanMarkdown(child);
    if (files.length > 0) {
      const bundle = dict();
      bundle.root = child;
      bundle.markdown_files = files.length;
      bundles.push(bundle);
    }
  }

  const seen = new Set();
  const unique = [];
  for (const bundle of bundles) {
    if (!seen.has(bundle.root)) {
      unique.push(bundle);
      seen.add(bundle.root);
    }
  }
  return unique;
}
