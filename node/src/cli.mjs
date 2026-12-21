// Command line interface for OKF Runtime.
//
// Argument parsing deliberately mirrors Python's argparse surface for
// this parser: prog name "okf", unambiguous long-option abbreviations,
// help/usage wrapping at terminal width, invalid-choice and
// unrecognized-argument errors on stderr with exit code 2.
import * as api from "./api.mjs";
import {
  PyFloat,
  PyFileNotFoundError,
  PyKeyError,
  PyNotADirectoryError,
  PyValueError,
  dict,
  isDict,
  parsePyInt,
  pyFloatRepr,
  pyJsonDumps,
  pyRepr,
  pySplitlines,
  pyStr,
} from "./py.mjs";

// The 20 commands shared with the Python CLI, including `mcp`
// (read-only MCP server over stdio in both implementations; the
// Node implementation additionally serves Streamable HTTP via
// `mcp --http`, so `mcp --help` intentionally diverges from
// Python's -- see node/test/parity/README.md).
const COMMANDS = [
  "discover", "catalog", "query", "show", "links", "backlinks", "graph",
  "ancestors", "descendants", "references", "compose", "trust",
  "lint-links", "verify-sources", "bundle-info", "manifest", "imports",
  "conformance", "computations", "mcp",
];

const PROJECTION_OPTIONS = [
  {
    long: "--fields", dest: "fields", metavar: "FIELDS",
    help: "Comma-separated fields to project.",
  },
  {
    long: "--count", dest: "count", action: "storeTrue",
    help: "Only report the count.",
  },
  {
    long: "--titles-only", dest: "titlesOnly", action: "storeTrue",
    help: "Only list titles.",
  },
];

function closureSubparser() {
  return {
    options: [
      HELP_OPTION,
      {
        long: "--depth", dest: "depth", metavar: "DEPTH", type: "int",
        help: "Max distance (default: 1 for references, unlimited otherwise).",
      },
      {
        long: "--via", dest: "via", metavar: "VIA", action: "append",
        help: "Only traverse edges via this key path or suffix (repeatable).",
      },
      ...PROJECTION_OPTIONS,
    ],
    positional: { dest: "conceptId", name: "concept_id", required: true },
  };
}

const HELP_OPTION = {
  long: "--help",
  short: "-h",
  dest: "help",
  action: "help",
  help: "show this help message and exit",
};

const MAIN_OPTIONS = [
  HELP_OPTION,
  { long: "--root", dest: "root", metavar: "ROOT", help: "Bundle root or scan root." },
  {
    long: "--cache-dir",
    dest: "cacheDir",
    metavar: "CACHE_DIR",
    help: "Cache directory (defaults to <root>/.cache).",
  },
  {
    long: "--format",
    dest: "format",
    metavar: "{json,yaml}",
    choices: ["json", "yaml"],
    help: "Output format.",
  },
];

const SUBPARSERS = {
  discover: { options: [HELP_OPTION], positional: null },
  catalog: {
    options: [
      HELP_OPTION,
      { long: "--verbose", dest: "verbose", action: "storeTrue", help: "Include links and backlinks." },
      { long: "--short", dest: "short", action: "storeTrue", help: "Only include id, path, type, and title." },
      ...PROJECTION_OPTIONS,
    ],
    positional: null,
  },
  query: {
    options: [HELP_OPTION, ...PROJECTION_OPTIONS],
    positional: { dest: "filters", nargs: "*", help: "Metadata filters as key=value." },
  },
  show: {
    options: [
      HELP_OPTION,
      { long: "--body", dest: "body", action: "storeTrue", help: "Include markdown body." },
    ],
    positional: { dest: "conceptId", name: "concept_id", required: true },
  },
  links: {
    options: [HELP_OPTION],
    positional: { dest: "conceptId", name: "concept_id", required: false },
  },
  backlinks: {
    options: [HELP_OPTION],
    positional: { dest: "conceptId", name: "concept_id", required: false },
  },
  graph: {
    options: [
      HELP_OPTION,
      { long: "--depth", dest: "depth", metavar: "DEPTH", type: "int" },
      { long: "--resolve-resources", dest: "resolveResources", action: "storeTrue" },
      {
        long: "--via",
        dest: "via",
        metavar: "VIA",
        action: "append",
        help: "Traverse edges with this source key path (repeatable).",
      },
      {
        long: "--path-edges",
        negLong: "--no-path-edges",
        dest: "pathEdges",
        action: "booleanOptional",
      },
    ],
    positional: { dest: "conceptId", name: "concept_id", required: true },
  },
  ancestors: closureSubparser(),
  descendants: closureSubparser(),
  references: closureSubparser(),
  compose: {
    options: [
      HELP_OPTION,
      { long: "--output-dir", dest: "outputDir", metavar: "OUTPUT_DIR" },
      { long: "--depth", dest: "depth", metavar: "DEPTH", type: "int" },
      {
        long: "--min-trust",
        dest: "minTrust",
        metavar: "{unverified,machine-confirmed,human-reviewed}",
        choices: ["unverified", "machine-confirmed", "human-reviewed"],
      },
      { long: "--resolve-resources", dest: "resolveResources", action: "storeTrue" },
      {
        long: "--path-edges",
        negLong: "--no-path-edges",
        dest: "pathEdges",
        action: "booleanOptional",
      },
    ],
    positional: { dest: "topic", name: "topic", required: true },
  },
  trust: {
    options: [HELP_OPTION],
    positional: { dest: "conceptId", name: "concept_id", required: false },
  },
  "lint-links": { options: [HELP_OPTION], positional: null },
  "verify-sources": { options: [HELP_OPTION], positional: null },
  "bundle-info": { options: [HELP_OPTION], positional: null },
  manifest: { options: [HELP_OPTION, ...PROJECTION_OPTIONS], positional: null },
  imports: {
    options: [
      HELP_OPTION,
      {
        long: "--closure", dest: "closure", action: "storeTrue",
        help: "Transitive import closure.",
      },
      {
        long: "--count", dest: "count", action: "storeTrue",
        help: "Only report the count.",
      },
      {
        long: "--titles-only", dest: "titlesOnly", action: "storeTrue",
        help: "Only list ontology resources.",
      },
      {
        long: "--fields", dest: "fields", metavar: "FIELDS",
        help: "Comma-separated fields to project.",
      },
    ],
    positional: {
      dest: "selector", name: "selector", required: false,
      help: "Ontology resource or unique substring.",
    },
  },
  conformance: { options: [HELP_OPTION], positional: null },
  computations: { options: [HELP_OPTION], positional: null },
  // --root/--cache-dir are accepted here as well as in the
  // global position, so both `okf --root <bundle> mcp` and
  // `okf mcp --root <bundle>` work (the latter is how MCP hosts are
  // usually configured); subcommand values win over global ones.
  mcp: {
    options: [
      HELP_OPTION,
      { long: "--root", dest: "root", metavar: "ROOT", help: "Bundle root to serve (read-only)." },
      {
        long: "--cache-dir",
        dest: "cacheDir",
        metavar: "CACHE_DIR",
        help: "Cache directory (defaults to a per-session temp dir, so the bundle is never written).",
      },
      {
        // Node-only: Streamable HTTP transport. Optional value:
        // bare --http binds 127.0.0.1:8765.
        long: "--http",
        dest: "http",
        metavar: "HOST:PORT",
        action: "optionalValue",
        usage: "[--http [HOST:PORT]]",
        invocation: "--http [HOST:PORT]",
        help: "Serve Streamable HTTP MCP instead of stdio (Node only; default 127.0.0.1:8765, endpoint POST /mcp, bearer token required).",
      },
      {
        long: "--http-token",
        dest: "httpToken",
        metavar: "TOKEN",
        help: "Bearer token for --http (default: OKF_MCP_TOKEN env, else generated and printed to stderr).",
      },
      {
        long: "--http-allow-host",
        dest: "httpAllowHosts",
        metavar: "HOST",
        action: "append",
        help: "Extra Host/Origin hostname to allow for --http, e.g. a reverse-proxy name (repeatable).",
      },
    ],
    positional: null,
  },
};

class ArgparseExit extends Error {
  constructor(code, stdout = "", stderr = "") {
    super("argparse exit");
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function terminalWidth() {
  const columns = Number.parseInt(process.env.COLUMNS ?? "", 10);
  if (Number.isInteger(columns) && columns > 0) return columns;
  return process.stdout.columns || process.stderr.columns || 80;
}

function optionUsage(option) {
  if (option.usage) return option.usage;
  if (option.action === "help") return "[-h]";
  if (option.action === "storeTrue") return `[${option.long}]`;
  if (option.action === "booleanOptional") {
    return `[${option.long} | ${option.negLong}]`;
  }
  return `[${option.long} ${option.metavar}]`;
}

function optionInvocation(option) {
  if (option.invocation) return option.invocation;
  if (option.action === "help") return "-h, --help";
  if (option.action === "storeTrue") return option.long;
  if (option.action === "booleanOptional") {
    return `${option.long}, ${option.negLong}`;
  }
  return `${option.long} ${option.metavar}`;
}

function positionalUsage(positional) {
  if (!positional) return [];
  if (positional.nargs === "*") return [`[${positional.dest} ...]`];
  return positional.required ? [positional.name] : [`[${positional.name}]`];
}

function wrapUsage(prog, optionalParts, positionalParts) {
  const prefix = "usage: ";
  const width = terminalWidth() - 2;
  const allParts = [...optionalParts, ...positionalParts];
  const oneLine = `${prefix}${prog}${allParts.length ? ` ${allParts.join(" ")}` : ""}`;
  if (oneLine.length <= width) return `${oneLine}\n`;
  const indent = " ".repeat(prefix.length + prog.length + 1);
  const wrapParts = (parts, firstLinePrefix) => {
    const lines = [];
    let line = firstLinePrefix;
    let hasPart = false;
    for (const part of parts) {
      if (hasPart && line.length + 1 + part.length > width) {
        lines.push(line);
        line = indent + part;
      } else {
        line = hasPart || firstLinePrefix !== indent
          ? `${line} ${part}`
          : indent + part;
        // When firstLinePrefix is the bare indent and this is the first
        // part, the branch above already produced indent + part via
        // the else arm; guard the double-space case:
        if (firstLinePrefix === indent && !hasPart && line === `${indent} ${part}`) {
          line = indent + part;
        }
      }
      hasPart = true;
    }
    if (hasPart || lines.length === 0) lines.push(line);
    return lines;
  };
  const lines = [
    ...wrapParts(optionalParts, `${prefix}${prog}`),
    ...(positionalParts.length ? wrapParts(positionalParts, indent) : []),
  ];
  return `${lines.join("\n")}\n`;
}

function mainUsage() {
  return wrapUsage(
    "okf",
    MAIN_OPTIONS.map(optionUsage),
    [`{${COMMANDS.join(",")}}`, "..."],
  );
}

function subUsage(command) {
  const spec = SUBPARSERS[command];
  return wrapUsage(
    `okf ${command}`,
    spec.options.map(optionUsage),
    positionalUsage(spec.positional),
  );
}

function wrapHelpText(text, width) {
  // textwrap.wrap equivalent for help strings (break on hyphens and
  // long words, collapse whitespace).
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return [];
  const words = [];
  for (const word of collapsed.split(" ")) {
    // textwrap breaks after hyphens within a word.
    let rest = word;
    while (rest.length > width && width > 0) {
      const hyphen = rest.lastIndexOf("-", width - 1);
      if (hyphen > 0) {
        words.push(rest.slice(0, hyphen + 1));
        rest = rest.slice(hyphen + 1);
      } else {
        words.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
    }
    if (rest) words.push(rest);
  }
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function formatHelp({ usage, description, positionals, options }) {
  const width = terminalWidth() - 2;
  const maxHelpPosition = Math.min(24, Math.max(width - 20, 2));
  const invocations = [
    ...positionals.map((p) => p.invocation),
    ...options.map(optionInvocation),
  ];
  const actionMaxLength = Math.max(
    ...invocations.map((invocation) => invocation.length + 2),
    0,
  );
  const helpPosition = Math.min(actionMaxLength + 2, maxHelpPosition);

  const formatAction = (invocation, help) => {
    const header = `  ${invocation}`;
    if (!help) return `${header}\n`;
    const helpLines = wrapHelpText(help, Math.max(width - helpPosition, 1));
    const indent = " ".repeat(helpPosition);
    if (header.length <= helpPosition - 2) {
      const first = `${header.padEnd(helpPosition)}${helpLines[0] ?? ""}`;
      const rest = helpLines.slice(1).map((line) => indent + line);
      return `${[first, ...rest].join("\n")}\n`;
    }
    return `${header}\n${helpLines.map((line) => indent + line).join("\n")}\n`;
  };

  let out = usage;
  if (description) {
    out += `\n${wrapHelpText(description, width).join("\n")}\n`;
  }
  if (positionals.length > 0) {
    out += "\npositional arguments:\n";
    for (const positional of positionals) {
      out += formatAction(positional.invocation, positional.help);
    }
  }
  out += "\noptions:\n";
  for (const option of options) {
    out += formatAction(optionInvocation(option), option.help);
  }
  return out;
}

function mainHelp() {
  return formatHelp({
    usage: mainUsage(),
    description: "Deterministic runtime for OKF bundles.",
    positionals: [{ invocation: `{${COMMANDS.join(",")}}` }],
    options: MAIN_OPTIONS,
  });
}

function subHelp(command) {
  const spec = SUBPARSERS[command];
  const positionals = spec.positional
    ? [{
        invocation: spec.positional.nargs === "*"
          ? spec.positional.dest
          : spec.positional.name,
        help: spec.positional.help,
      }]
    : [];
  return formatHelp({
    usage: subUsage(command),
    description: null,
    positionals,
    options: spec.options,
  });
}

function argparseError(usage, prog, message) {
  throw new ArgparseExit(2, "", `${usage}${prog}: error: ${message}\n`);
}

function isNegativeNumber(text) {
  return /^-\d|^-(\d*\.\d+)$/.test(text) || /^-\.\d/.test(text);
}

function looksLikeOption(text) {
  return text.length > 1 && text[0] === "-" && !isNegativeNumber(text);
}

function matchLongOption(options, name) {
  // name includes the leading '--'. Exact match wins; otherwise an
  // unambiguous prefix (argparse allow_abbrev).
  const candidates = [];
  for (const option of options) {
    for (const long of [option.long, option.negLong].filter(Boolean)) {
      if (long === name) return { option, long };
      if (long.startsWith(name)) candidates.push({ option, long });
    }
  }
  const distinct = [...new Set(candidates.map((c) => c.option))];
  if (distinct.length === 1) return candidates[0];
  if (distinct.length > 1) return { ambiguous: candidates };
  return null;
}

function optionDisplayName(option) {
  return option.action === "booleanOptional"
    ? `${option.long}/${option.negLong}`
    : option.long;
}

function parseOptionValue(option, value, usage, prog) {
  if (option.choices && !option.choices.includes(value)) {
    // Choices are printed unquoted (str(), not repr()), matching
    // current CPython argparse (gh-86357, backported to 3.12; CI's
    // 3.12.16 is unquoted where older 3.12.3 was quoted). The parity
    // harness normalizes this quoting difference (N4).
    argparseError(
      usage,
      prog,
      `argument ${option.long}: invalid choice: ${pyRepr(value)} ` +
        `(choose from ${option.choices.join(", ")})`,
    );
  }
  if (option.type === "int") {
    const parsed = parsePyInt(value);
    if (parsed === null) {
      argparseError(
        usage,
        prog,
        `argument ${option.long}: invalid int value: ${pyRepr(value)}`,
      );
    }
    return parsed >= BigInt(Number.MIN_SAFE_INTEGER) &&
      parsed <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(parsed)
      : parsed;
  }
  return value;
}

function applyOption(args, option, long, value) {
  if (option.action === "storeTrue") args[option.dest] = true;
  else if (option.action === "booleanOptional") {
    args[option.dest] = long === option.long;
  } else if (option.action === "append") {
    if (!args[option.dest]) args[option.dest] = [];
    args[option.dest].push(value);
  } else args[option.dest] = value;
}

function defaults() {
  return {
    root: ".",
    cacheDir: null,
    format: "json",
    command: null,
    verbose: false,
    short: false,
    filters: [],
    conceptId: null,
    body: false,
    depth: null,
    fields: null,
    count: false,
    titlesOnly: false,
    closure: false,
    selector: null,
    resolveResources: false,
    via: [],
    pathEdges: null,
    outputDir: null,
    minTrust: null,
    topic: null,
    http: null,
    httpToken: null,
    httpAllowHosts: [],
  };
}

export function parseArgs(argv) {
  const args = defaults();
  const extras = [];
  let index = 0;

  // Main parser: global options until the subcommand positional.
  while (index < argv.length) {
    const arg = argv[index];
    if (arg.startsWith("--") && arg !== "--") {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const explicit = eq === -1 ? null : arg.slice(eq + 1);
      const match = matchLongOption(MAIN_OPTIONS, name);
      if (!match || match.ambiguous) {
        if (match?.ambiguous) {
          argparseError(
            mainUsage(),
            "okf",
            `ambiguous option: ${name} could match ` +
              match.ambiguous.map((c) => c.long).join(", "),
          );
        }
        extras.push(arg);
        index++;
        continue;
      }
      const { option, long } = match;
      if (option.action === "help") {
        if (explicit !== null) {
          argparseError(
            mainUsage(),
            "okf",
            `argument --help: ignored explicit argument ${pyRepr(explicit)}`,
          );
        }
        throw new ArgparseExit(0, mainHelp(), "");
      }
      let value = explicit;
      if (value === null) {
        const next = argv[index + 1];
        if (next === undefined || looksLikeOption(next)) {
          argparseError(
            mainUsage(),
            "okf",
            `argument ${long}: expected one argument`,
          );
        }
        value = next;
        index++;
      }
      applyOption(
        args,
        option,
        long,
        parseOptionValue(option, value, mainUsage(), "okf"),
      );
      index++;
      continue;
    }
    if (arg !== "--" && arg.length > 1 && arg[0] === "-" && !isNegativeNumber(arg)) {
      if (arg[1] === "h") throw new ArgparseExit(0, mainHelp(), "");
      extras.push(arg);
      index++;
      continue;
    }
    // Positional: the subcommand (argparse takes '--' itself as the
    // command value here, which then fails the choices check).
    if (!COMMANDS.includes(arg)) {
      argparseError(
        mainUsage(),
        "okf",
        `argument command: invalid choice: ${pyRepr(arg)} ` +
          `(choose from ${COMMANDS.join(", ")})`,
      );
    }
    args.command = arg;
    index++;
    break;
  }

  if (args.command === null) {
    argparseError(
      mainUsage(),
      "okf",
      "the following arguments are required: command",
    );
  }

  parseSubcommand(args, argv.slice(index), extras);

  if (extras.length > 0) {
    argparseError(
      mainUsage(),
      "okf",
      `unrecognized arguments: ${extras.join(" ")}`,
    );
  }
  return args;
}

function parseSubcommand(args, argv, extras) {
  const command = args.command;
  const spec = SUBPARSERS[command];
  const usage = () => subUsage(command);
  const prog = `okf ${command}`;
  const positionalValues = [];
  let index = 0;
  let onlyPositional = false;

  const addPositional = (value) => {
    if (!spec.positional) {
      extras.push(value);
    } else if (spec.positional.nargs === "*") {
      positionalValues.push(value);
    } else if (positionalValues.length === 0) {
      positionalValues.push(value);
    } else {
      extras.push(value);
    }
  };

  while (index < argv.length) {
    const arg = argv[index];
    if (onlyPositional) {
      addPositional(arg);
      index++;
      continue;
    }
    if (arg === "--") {
      if (spec.positional) {
        onlyPositional = true;
        index++;
      } else {
        // No positional to absorb it: '--' and everything after are
        // unrecognized, matching argparse.
        extras.push(...argv.slice(index));
        index = argv.length;
      }
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const explicit = eq === -1 ? null : arg.slice(eq + 1);
      const match = matchLongOption(spec.options, name);
      if (!match || match.ambiguous) {
        if (match?.ambiguous) {
          argparseError(
            usage(),
            prog,
            `ambiguous option: ${name} could match ` +
              match.ambiguous.map((c) => c.long).join(", "),
          );
        }
        extras.push(arg);
        index++;
        continue;
      }
      const { option, long } = match;
      if (option.action === "help") {
        if (explicit !== null) {
          argparseError(
            usage(),
            prog,
            `argument --help: ignored explicit argument ${pyRepr(explicit)}`,
          );
        }
        throw new ArgparseExit(0, subHelp(command), "");
      }
      if (option.action === "optionalValue") {
        let value = explicit;
        if (value === null) {
          const next = argv[index + 1];
          if (next !== undefined && !looksLikeOption(next)) {
            value = next;
            index++;
          } else {
            value = true;
          }
        }
        args[option.dest] = value;
        index++;
        continue;
      }
      if (option.action === "storeTrue" || option.action === "booleanOptional") {
        if (explicit !== null) {
          argparseError(
            usage(),
            prog,
            `argument ${optionDisplayName(option)}: ignored explicit argument ${pyRepr(explicit)}`,
          );
        }
        applyOption(args, option, long, null);
        index++;
        continue;
      }
      let value = explicit;
      if (value === null) {
        const next = argv[index + 1];
        if (next === undefined || looksLikeOption(next)) {
          argparseError(usage(), prog, `argument ${long}: expected one argument`);
        }
        value = next;
        index++;
      }
      applyOption(args, option, long, parseOptionValue(option, value, usage(), prog));
      index++;
      continue;
    }
    if (arg.length > 1 && arg[0] === "-" && !isNegativeNumber(arg)) {
      if (arg[1] === "h") throw new ArgparseExit(0, subHelp(command), "");
      extras.push(arg);
      index++;
      continue;
    }
    addPositional(arg);
    index++;
  }

  if (spec.positional) {
    if (spec.positional.nargs === "*") {
      args[spec.positional.dest] = positionalValues;
    } else if (positionalValues.length > 0) {
      args[spec.positional.dest] = positionalValues[0];
    } else if (spec.positional.required) {
      argparseError(
        usage(),
        prog,
        `the following arguments are required: ${spec.positional.name}`,
      );
    }
  }
}

export function parseFilters(filters) {
  const parsed = dict();
  for (const item of filters) {
    const eq = item.indexOf("=");
    if (eq === -1) {
      throw new PyValueError(`Invalid filter ${pyRepr(item)}; expected key=value`);
    }
    parsed[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return parsed;
}

export function runCommand(args) {
  switch (args.command) {
    case "discover":
      return api.discover(args.root);
    case "catalog": {
      const records = api.catalog(args.root, {
        includeLinks: args.verbose,
        cacheDir: args.cacheDir,
        fields: args.fields,
        count: args.count,
        titlesOnly: args.titlesOnly,
      });
      if (args.count || args.titlesOnly || args.fields) return records;
      return args.short ? api.shortCatalog(records) : records;
    }
    case "query":
      return api.query(args.root, parseFilters(args.filters), {
        cacheDir: args.cacheDir,
        fields: args.fields,
        count: args.count,
        titlesOnly: args.titlesOnly,
      });
    case "show":
      return api.show(args.root, args.conceptId, {
        includeBody: args.body,
        cacheDir: args.cacheDir,
      });
    case "links":
      return api.links(args.root, args.conceptId, { cacheDir: args.cacheDir });
    case "backlinks":
      return api.backlinks(args.root, args.conceptId, { cacheDir: args.cacheDir });
    case "graph":
      return api.graph(args.root, args.conceptId, {
        depth: args.depth ?? 1,
        resolveResources: args.resolveResources,
        cacheDir: args.cacheDir,
        via: args.via.length > 0 ? args.via : null,
        pathEdges: args.pathEdges,
      });
    case "ancestors":
    case "descendants":
    case "references":
      return api[args.command](args.root, args.conceptId, {
        depth: args.depth ?? (args.command === "references" ? 1 : null),
        via: args.via.length > 0 ? args.via : null,
        fields: args.fields,
        count: args.count,
        titlesOnly: args.titlesOnly,
        cacheDir: args.cacheDir,
      });
    case "compose":
      return api.compose(args.root, args.topic, {
        outputDir: args.outputDir,
        depth: args.depth ?? 1,
        minTrust: args.minTrust,
        resolveResources: args.resolveResources,
        cacheDir: args.cacheDir,
        pathEdges: args.pathEdges,
      });
    case "trust":
      return api.trust(args.root, args.conceptId, { cacheDir: args.cacheDir });
    case "lint-links":
      return api.lintLinks(args.root, { cacheDir: args.cacheDir });
    case "verify-sources":
      return api.verifySources(args.root, { cacheDir: args.cacheDir });
    case "bundle-info":
      return api.bundleInfo(args.root, { cacheDir: args.cacheDir });
    case "manifest":
      return api.manifest(args.root, {
        cacheDir: args.cacheDir,
        fields: args.fields,
        count: args.count,
        titlesOnly: args.titlesOnly,
      });
    case "imports":
      return api.imports(args.root, args.selector, {
        closure: args.closure,
        count: args.count,
        titlesOnly: args.titlesOnly,
        fields: args.fields,
        cacheDir: args.cacheDir,
      });
    case "conformance":
      return api.conformance(args.root, { cacheDir: args.cacheDir });
    case "computations":
      return api.computations(args.root, { cacheDir: args.cacheDir });
    default:
      throw new PyValueError(`Unknown command: ${args.command}`);
  }
}

export function formatOutput(value, outputFormat) {
  if (outputFormat === "json") {
    return pyJsonDumps(value, { indent: 2, sortKeys: true });
  }
  return dumpYaml(value);
}

/** The hand-rolled YAML-like emitter from the Python CLI (not real
 * YAML): scalars containing :#{}[] or a newline are JSON-quoted, and
 * empty collections render as an empty line. */
export function dumpYaml(value, indent = 0) {
  const prefix = " ".repeat(indent);
  if (isDict(value)) {
    const lines = [];
    for (const [key, item] of Object.entries(value)) {
      if (isDict(item) || Array.isArray(item)) {
        lines.push(`${prefix}${key}:`);
        lines.push(dumpYaml(item, indent + 2));
      } else {
        lines.push(`${prefix}${key}: ${formatScalar(item)}`);
      }
    }
    return lines.join("\n");
  }
  if (Array.isArray(value)) {
    const lines = [];
    for (const item of value) {
      if (isDict(item) || Array.isArray(item)) {
        const rendered = dumpYaml(item, indent + 2);
        const renderedLines = pySplitlines(rendered);
        if (renderedLines.length > 0) {
          lines.push(`${prefix}- ${renderedLines[0].replace(/^\s+/, "")}`);
          for (const line of renderedLines.slice(1)) {
            lines.push(`${prefix}  ${line}`);
          }
        } else {
          lines.push(`${prefix}-`);
        }
      } else {
        lines.push(`${prefix}- ${formatScalar(item)}`);
      }
    }
    return lines.join("\n");
  }
  return `${prefix}${formatScalar(value)}`;
}

function formatScalar(value) {
  if (value === null || value === undefined) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value);
  }
  const text = pyStr(value);
  if (
    !text ||
    [...text].some((ch) => [":", "#", "\n", "{", "}", "[", "]"].includes(ch))
  ) {
    return pyJsonDumps(text);
  }
  return text;
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof ArgparseExit) {
      if (error.stdout) process.stdout.write(error.stdout);
      if (error.stderr) process.stderr.write(error.stderr);
      return error.code;
    }
    throw error;
  }
  if (args.command === "mcp") {
    if (args.format !== "json") {
      process.stderr.write(
        "okf: error: argument --format: mcp speaks JSON-RPC over stdio; " +
          "--format is not supported\n",
      );
      return 2;
    }
    if (
      args.http === null &&
      (args.httpToken !== null || args.httpAllowHosts.length > 0)
    ) {
      process.stderr.write(
        "okf: error: argument --http-token/--http-allow-host: " +
          "requires --http\n",
      );
      return 2;
    }
    // Async server (stdio, or Streamable HTTP with --http); returns
    // a Promise<number> (see bin entry). Root/address/listen
    // failures surface as handled errors, exit code 2, nothing on
    // stdout.
    const run =
      args.http !== null
        ? import("./mcp/http.mjs").then(
            ({ parseHttpAddress, runMcpHttpServer }) => {
              const { host, port } = parseHttpAddress(args.http);
              return runMcpHttpServer({
                root: args.root,
                cacheDir: args.cacheDir,
                host,
                port,
                token: args.httpToken ?? undefined,
                allowedHosts: args.httpAllowHosts,
              });
            },
          )
        : import("./mcp/server.mjs").then(({ runMcpServer }) =>
            runMcpServer({ root: args.root, cacheDir: args.cacheDir }),
          );
    return run
      .catch((error) => {
        if (
          error instanceof PyFileNotFoundError ||
          error instanceof PyKeyError ||
          error instanceof PyNotADirectoryError ||
          error instanceof PyValueError
        ) {
          const message =
            error instanceof PyKeyError ? pyRepr(error.message) : error.message;
          process.stderr.write(`${message}\n`);
          return 2;
        }
        throw error;
      });
  }
  let result;
  try {
    result = runCommand(args);
  } catch (error) {
    if (
      error instanceof PyFileNotFoundError ||
      error instanceof PyKeyError ||
      error instanceof PyNotADirectoryError ||
      error instanceof PyValueError
    ) {
      // str(KeyError) is the repr of its argument.
      const message =
        error instanceof PyKeyError ? pyRepr(error.message) : error.message;
      process.stderr.write(`${message}\n`);
      return 2;
    }
    throw error;
  }
  process.stdout.write(`${formatOutput(result, args.format)}\n`);
  return 0;
}
