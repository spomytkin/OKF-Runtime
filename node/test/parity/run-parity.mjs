#!/usr/bin/env node
// Python-vs-Node parity harness for OKF Runtime. Zero dependencies (Node >= 18).
//
// For every case in cases.json it runs, with identical argv (modulo the
// per-implementation temp paths substituted for {CACHE}/{OUT}):
//   Python: python3 -B -m okf_runtime.cli --root <root> --cache-dir <tmp> [--format yaml] <args>
//   Node:   node <repo>/node/bin/okf-runtime.mjs --root <root> --cache-dir <tmp> [--format yaml] <args>
// (-B / PYTHONDONTWRITEBYTECODE only suppress .pyc writes in the checkout; no
// output effect. PYTHONPATH=<repo> lets both run from an isolated temp cwd.)
// Lives at node/test/parity/; the repo root defaults to ../../.. from here
// (override with --repo for another checkout).
//
// Comparison: exit code (vs the case's expectExit and vs each other), stderr
// text, and stdout -- parsed + deep-diffed when both sides emit JSON.
// Cases marked "compare": "exit-code-only" compare exit codes only
// (no current case needs it: both CLIs expose the same 20 commands,
// `mcp` included, so usage/help text matches). See README.md.
// exact text otherwise (YAML output and error cases). For compose cases the
// output tree is also compared: relative file list, .md contents verbatim,
// boundary.json parsed + deep-diffed.
//
// NORMALIZATIONS (the only ones; each is environment/nondeterminism, never
// semantics -- see README.md for justification):
//   N1. Per-implementation temp paths (cache dir, compose output dir, work
//       cwd, missing-root path, temp base) -> <CACHE>/<OUT>/<WORK>/<MISSING>/<TMP>.
//       They differ by construction between the two runs.
//   N2. Absolute repo checkout path -> <REPO> (fixture roots become
//       <REPO>/tests/fixtures/...). Identical for both implementations in a
//       run; normalized so goldens are portable across machines/checkouts.
//   N3. Compose default-output uuid: okf-compose-<32 hex> -> okf-compose-<UUID>.
//   N4. argparse invalid-choice quoting: (choose from 'a', 'b') ->
//       (choose from a, b). CPython changed choices from repr() to
//       str() in gh-86357 (backported to 3.12), so the Python side's
//       quoting depends on the patch version (3.12.3 quoted, CI's
//       3.12.16 unquoted); the Node CLI matches current CPython.
//       compose-samples-default-output-cache-dir omits --output-dir: with
//       the harness's --cache-dir, default output lands under
//       <CACHE>/compositions/ in both implementations (#21), so the
//       fixture root stays untouched.
// NOT normalized: key order is irrelevant only because JSON is parsed before
// diffing; array order, stderr wording/quoting, YAML text, is_stale and any
// other derived field must match exactly. (is_stale depends on the current
// date: both sides run back-to-back with TZ=UTC, so a parity run is sound,
// but goldens can legitimately change when a fixture crosses stale_after.)
//
// Usage:
//   node run-parity.mjs [--repo <path>] [--cases <path>] [--only <regex>]
//                       [--capture-golden] [--golden-only] [--golden-dir <path>]
//                       [--node-cli <path>] [--python <exe>] [--timeout <ms>]
//                       [--allow-missing-node] [--keep-temp] [--verbose]
// Exit: 0 = all compared cases pass (and Python met every expectExit);
//       1 = any failure, or Node CLI missing in parity mode;
//       2 = harness misuse (bad flags/cases file).
// --golden-only captures Python goldens and skips Node entirely (exit 0 if
// Python met every expectExit). --capture-golden also writes goldens during
// a parity run; with Node missing it still exits 0 if Python was clean
// (golden capture is the deliverable in that situation).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMANDS = ["discover", "catalog", "query", "show", "links", "backlinks", "graph",
  "ancestors", "descendants", "references", "compose", "trust", "lint-links",
  "verify-sources", "bundle-info", "manifest", "imports", "conformance", "computations"];

function parseArgs(argv) {
  const opts = {
    repo: path.resolve(HERE, "..", "..", ".."),
    cases: path.join(HERE, "cases.json"),
    goldenDir: path.join(HERE, "golden"),
    nodeCli: null, python: "python3", only: null, timeout: 30000,
    captureGolden: false, goldenOnly: false, allowMissingNode: false,
    keepTemp: false, verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (++i >= argv.length) throw new Error(`missing value for ${a}`); return argv[i]; };
    switch (a) {
      case "--repo": opts.repo = path.resolve(next()); break;
      case "--cases": opts.cases = path.resolve(next()); break;
      case "--golden-dir": opts.goldenDir = path.resolve(next()); break;
      case "--node-cli": opts.nodeCli = path.resolve(next()); break;
      case "--python": opts.python = next(); break;
      case "--only": opts.only = new RegExp(next()); break;
      case "--timeout": opts.timeout = Number(next()); break;
      case "--capture-golden": opts.captureGolden = true; break;
      case "--golden-only": opts.goldenOnly = true; opts.captureGolden = true; break;
      case "--allow-missing-node": opts.allowMissingNode = true; break;
      case "--keep-temp": opts.keepTemp = true; break;
      case "--verbose": opts.verbose = true; break;
      case "--help": case "-h": console.log("See header comment / README.md"); process.exit(0);
      default: throw new Error(`unknown flag: ${a}`);
    }
  }
  if (!opts.nodeCli) opts.nodeCli = path.join(opts.repo, "node", "bin", "okf-runtime.mjs");
  return opts;
}

function resolveRoot(spec, ctx) {
  if (spec === "{MISSING}") return ctx.missing;
  if (spec.startsWith("@")) return path.join(ctx.repo, spec.slice(1));
  return path.join(ctx.repo, "tests", "fixtures", spec);
}

function substitute(value, ctx) {
  return value
    .replaceAll("{ROOT}", ctx.root)
    .replaceAll("{CACHE}", ctx.cache)
    .replaceAll("{OUT}", ctx.out)
    .replaceAll("{MISSING}", ctx.missing)
    .replaceAll("{REPO}", ctx.repo)
    .replaceAll("{FIXTURES}", path.join(ctx.repo, "tests", "fixtures"));
}

function buildArgv(testCase, ctx) {
  if (testCase.rawArgs) return testCase.rawArgs.map((a) => substitute(a, ctx));
  const argv = ["--root", ctx.root, "--cache-dir", ctx.cache];
  if (testCase.format && testCase.format !== "json") argv.push("--format", testCase.format);
  return argv.concat((testCase.args || []).map((a) => substitute(a, ctx)));
}

function commandOf(testCase) {
  const args = testCase.args || testCase.rawArgs || [];
  return args.find((a) => COMMANDS.includes(a)) || "(cli)";
}

// N1+N2+N3, longest paths first so nested prefixes don't shadow each other.
function normalizeString(text, ctx) {
  const pairs = [
    [ctx.out, "<OUT>"], [ctx.cache, "<CACHE>"], [ctx.work, "<WORK>"],
    [ctx.missing, "<MISSING>"], [ctx.tmpBase, "<TMP>"], [ctx.repo, "<REPO>"],
  ].sort((a, b) => b[0].length - a[0].length);
  let result = text;
  for (const [from, to] of pairs) result = result.split(from).join(to);
  return result
    .replace(/okf-compose-[0-9a-f]{32}/g, "okf-compose-<UUID>")
    .replace(/\(choose from ((?:'[^']*'(?:, )?)+)\)/g,
      (match, choices) => `(choose from ${choices.replaceAll("'", "")})`);
}

function normalizeValue(value, ctx) {
  if (typeof value === "string") return normalizeString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, ctx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeValue(v, ctx)]));
  }
  return value;
}

function listTree(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = [];
  const walk = (d, rel) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(d, entry.name), r);
      else if (entry.isFile()) files.push(r);
    }
  };
  walk(dir, "");
  return files;
}

function readComposeTree(outDir, ctx) {
  const files = listTree(outDir);
  if (files === null) return null;
  const contents = {};
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(outDir, rel), "utf8");
    if (rel.endsWith(".json")) {
      try { contents[rel] = normalizeValue(JSON.parse(raw), ctx); continue; } catch { /* fall through to text */ }
    }
    contents[rel] = normalizeString(raw, ctx);
  }
  return { files, contents };
}

function runOne(kind, testCase, opts, tmpBase) {
  const dir = fs.mkdtempSync(path.join(tmpBase, `${testCase.id}-${kind}-`));
  const ctx = {
    repo: opts.repo, tmpBase,
    cache: path.join(dir, "cache"),
    out: path.join(dir, "compose-out"),
    work: path.join(dir, "work"),
    missing: path.join(dir, "missing-root"),
    root: null,
  };
  fs.mkdirSync(ctx.work, { recursive: true });
  ctx.root = resolveRoot(testCase.root || "samples", ctx);
  const argv = buildArgv(testCase, ctx);
  const isCompose = (testCase.args || []).includes("{OUT}");
  const cmd = kind === "python" ? opts.python : process.execPath;
  const cmdArgs = kind === "python"
    ? ["-B", "-m", "okf_runtime.cli", ...argv]
    : [opts.nodeCli, ...argv];
  const proc = spawnSync(cmd, cmdArgs, {
    cwd: ctx.work, timeout: opts.timeout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    // Per-case env (e.g. COLUMNS for narrow-width wrapping) applies to
    // both implementations identically, after the inherited env.
    env: { ...process.env, TZ: "UTC", PYTHONDONTWRITEBYTECODE: "1",
           PYTHONPATH: opts.repo, ...(testCase.env || {}) },
  });
  const stdout = proc.stdout ?? "";
  const stderr = proc.stderr ?? "";
  let parsed = null, parseOk = false;
  if (stdout.trim() !== "") {
    try { parsed = JSON.parse(stdout); parseOk = true; } catch { /* text output */ }
  }
  return {
    kind, argv, ctx,
    exitCode: proc.status,
    spawnError: proc.error ? String(proc.error.message || proc.error) : null,
    stdoutNorm: normalizeString(stdout, ctx),
    stderrNorm: normalizeString(stderr, ctx),
    parsedNorm: parseOk ? normalizeValue(parsed, ctx) : null,
    parseOk,
    composeTree: isCompose ? readComposeTree(ctx.out, ctx) : undefined,
  };
}

function excerpt(value, limit = 220) {
  const text = (typeof value === "string" ? value : JSON.stringify(value))?.replaceAll("\n", "\\n");
  if (text === undefined) return "undefined";
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

// Deep diff, array-order-sensitive. Returns up to `max` human-readable diffs.
function deepDiff(a, b, at = "$", diffs = [], max = 8) {
  if (diffs.length >= max) return diffs;
  if (Object.is(a, b)) return diffs;
  const aObj = a !== null && typeof a === "object";
  const bObj = b !== null && typeof b === "object";
  if (!aObj || !bObj || Array.isArray(a) !== Array.isArray(b)) {
    diffs.push(`${at}: python=${excerpt(a)} node=${excerpt(b)}`);
    return diffs;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) diffs.push(`${at}: array length python=${a.length} node=${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && diffs.length < max; i++) {
      deepDiff(a[i], b[i], `${at}[${i}]`, diffs, max);
    }
    return diffs;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const key of keys) {
    if (diffs.length >= max) break;
    if (!(key in a)) diffs.push(`${at}.${key}: missing in python, node=${excerpt(b[key])}`);
    else if (!(key in b)) diffs.push(`${at}.${key}: missing in node, python=${excerpt(a[key])}`);
    else deepDiff(a[key], b[key], `${at}.${key}`, diffs, max);
  }
  return diffs;
}

function compareRuns(py, node) {
  const diffs = [];
  if (py.exitCode !== node.exitCode) diffs.push(`exit code: python=${py.exitCode} node=${node.exitCode}`);
  if (py.stderrNorm !== node.stderrNorm) {
    diffs.push(`stderr: python=${excerpt(py.stderrNorm)} node=${excerpt(node.stderrNorm)}`);
  }
  if (py.parseOk && node.parseOk) {
    diffs.push(...deepDiff(py.parsedNorm, node.parsedNorm).map((d) => `stdout ${d}`));
  } else if (py.stdoutNorm !== node.stdoutNorm) {
    diffs.push(`stdout (text): python=${excerpt(py.stdoutNorm)} node=${excerpt(node.stdoutNorm)}`);
  }
  if (py.composeTree !== undefined || node.composeTree !== undefined) {
    if (JSON.stringify(py.composeTree) !== JSON.stringify(node.composeTree)) {
      diffs.push(...deepDiff(py.composeTree, node.composeTree, "$composeTree").map((d) => `compose ${d}`));
      if (diffs.length === 0) diffs.push("compose tree differs");
    }
  }
  return diffs;
}

function writeGolden(testCase, py, opts) {
  fs.mkdirSync(opts.goldenDir, { recursive: true });
  const golden = {
    id: testCase.id,
    root: testCase.root || "samples",
    format: testCase.format || "json",
    args: testCase.args || null,
    rawArgs: testCase.rawArgs || null,
    expectExit: testCase.expectExit ?? 0,
    ...(testCase.env ? { env: testCase.env } : {}),
    exitCode: py.exitCode,
    stdout: py.parseOk ? py.parsedNorm : py.stdoutNorm,
    stdoutIsJson: py.parseOk,
    stderr: py.stderrNorm,
  };
  if (py.composeTree !== undefined) golden.composeTree = py.composeTree;
  fs.writeFileSync(path.join(opts.goldenDir, `${testCase.id}.json`), `${JSON.stringify(golden, null, 2)}\n`);
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  let cases;
  try {
    cases = JSON.parse(fs.readFileSync(opts.cases, "utf8")).cases;
  } catch (e) { console.error(`cannot read cases: ${e.message}`); process.exit(2); }
  if (opts.only) cases = cases.filter((c) => opts.only.test(c.id));
  if (!cases.length) { console.error("no cases selected"); process.exit(2); }
  const ids = new Set();
  for (const c of cases) { if (ids.has(c.id)) { console.error(`duplicate case id: ${c.id}`); process.exit(2); } ids.add(c.id); }

  const nodeExists = fs.existsSync(opts.nodeCli);
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "okf-parity-"));
  const stats = new Map(); // command -> {total, pass, fail, nodeMissing, pythonBad}
  const failures = [];
  let pythonBad = 0, nodeMissing = 0, passed = 0, failed = 0;

  try {
    for (const testCase of cases) {
      const command = commandOf(testCase);
      const s = stats.get(command) || { total: 0, pass: 0, fail: 0, nodeMissing: 0, pythonBad: 0 };
      s.total++; stats.set(command, s);
      const expectExit = testCase.expectExit ?? 0;

      const py = runOne("python", testCase, opts, tmpBase);
      if (py.spawnError || py.exitCode !== expectExit) {
        pythonBad++; s.pythonBad++; failed++; s.fail++;
        failures.push({ id: testCase.id, kind: "python-expectation",
          diffs: [`python exit=${py.exitCode} expected=${expectExit}${py.spawnError ? ` spawnError=${py.spawnError}` : ""}`,
                  `stderr=${excerpt(py.stderrNorm)}`, `stdout=${excerpt(py.stdoutNorm)}`] });
        continue;
      }
      if (opts.captureGolden) writeGolden(testCase, py, opts);
      if (opts.goldenOnly) { passed++; s.pass++; continue; }
      if (!nodeExists) {
        nodeMissing++; s.nodeMissing++;
        if (opts.verbose) console.log(`NODE-MISSING ${testCase.id}`);
        continue;
      }
      const node = runOne("node", testCase, opts, tmpBase);
      const diffs = node.spawnError
        ? [`node spawn error: ${node.spawnError}`]
        : testCase.compare === "exit-code-only"
          ? (py.exitCode !== node.exitCode
              ? [`exit code: python=${py.exitCode} node=${node.exitCode}`]
              : [])
          : compareRuns(py, node);
      if (node.exitCode !== expectExit && !diffs.some((d) => d.startsWith("exit code"))) {
        diffs.push(`node exit=${node.exitCode} expected=${expectExit}`);
      }
      if (diffs.length) {
        failed++; s.fail++;
        failures.push({ id: testCase.id, kind: "parity", diffs });
      } else {
        passed++; s.pass++;
        if (opts.verbose) console.log(`PASS ${testCase.id}`);
      }
    }
  } finally {
    if (opts.keepTemp) console.log(`temp kept at ${tmpBase}`);
    else fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  if (opts.captureGolden) {
    const index = {
      description: "Python golden outputs (normalized: <REPO>/<OUT>/<CACHE>/<MISSING> placeholders). Regenerate: node run-parity.mjs --golden-only",
      caseCount: cases.length,
      byCommand: Object.fromEntries([...stats.entries()].sort().map(([k, v]) => [k, v.total])),
      cases: cases.map((c) => c.id),
    };
    fs.mkdirSync(opts.goldenDir, { recursive: true });
    fs.writeFileSync(path.join(opts.goldenDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  }

  console.log(`\nOKF Runtime parity: ${cases.length} cases, repo=${opts.repo}`);
  console.log(`node CLI: ${nodeExists ? opts.nodeCli : `MISSING (${opts.nodeCli})`}`);
  console.log("\ncommand           total  pass  fail  node-missing  python-expectation-fail");
  for (const [command, s] of [...stats.entries()].sort()) {
    console.log(`${command.padEnd(17)} ${String(s.total).padStart(5)} ${String(s.pass).padStart(5)} ${String(s.fail).padStart(5)} ${String(s.nodeMissing).padStart(13)} ${String(s.pythonBad).padStart(24)}`);
  }
  console.log(`${"TOTAL".padEnd(17)} ${String(cases.length).padStart(5)} ${String(passed).padStart(5)} ${String(failed).padStart(5)} ${String(nodeMissing).padStart(13)} ${String(pythonBad).padStart(24)}`);

  if (failures.length) {
    console.log("\nFailures:");
    for (const f of failures) {
      console.log(`\n  FAIL ${f.id} (${f.kind})`);
      for (const d of f.diffs.slice(0, 8)) console.log(`    ${d}`);
    }
  }
  if (nodeMissing && !opts.goldenOnly) {
    console.log(`\nNode CLI missing for ${nodeMissing} case(s); Python goldens ${opts.captureGolden ? "captured" : "not captured (use --capture-golden)"}.`);
  }
  if (opts.captureGolden) console.log(`Goldens written to ${opts.goldenDir}`);

  const missingIsFailure = nodeMissing > 0 && !opts.allowMissingNode && !opts.captureGolden;
  process.exit(failed > 0 || missingIsFailure ? 1 : 0);
}

main();
