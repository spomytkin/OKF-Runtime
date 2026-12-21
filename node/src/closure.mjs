// Typed-edge closure, projection, and ontology manifest/imports.
// Mirror of okf_runtime/closure.py -- see that module for the model:
// typed edges from exact metadata resource-IRI matches (via = key
// path, provenance subtrees excluded), body links via="body",
// external IRI nodes, parent-field defaults, references semantics,
// and sources[].resource-derived ontologies/imports.
import { PyValueError, dict, isDict, pyCompare, pyRepr, pySorted } from "./py.mjs";

const PROVENANCE_KEYS = new Set(["sources", "generated", "verified"]);
const PARENT_SEGMENTS = new Set(["parent", "parents", "broader"]);
const PARENT_SUFFIXES = ["subclass-of", "subproperty-of"];
const IRI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:(\/\/|[^/\s])\S*$/;

function isIri(value) {
  return IRI_RE.test(value) && !value.includes(" ");
}

function lastSegment(via) {
  const at = via.lastIndexOf(".");
  return at === -1 ? via : via.slice(at + 1);
}

export function isParentVia(via) {
  const segment = lastSegment(via);
  return (
    PARENT_SEGMENTS.has(segment) ||
    PARENT_SUFFIXES.some((suffix) => segment.endsWith(suffix))
  );
}

export function viaMatches(via, filters) {
  const segment = lastSegment(via);
  for (const wanted of filters) {
    if (via === wanted || via.endsWith(`.${wanted}`)) return true;
    if (segment === wanted || segment.endsWith(`-${wanted}`)) return true;
  }
  return false;
}

function* metadataStrings(value, keyPath = "") {
  if (typeof value === "string") {
    yield [value, keyPath];
  } else if (isDict(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (!keyPath && PROVENANCE_KEYS.has(String(key))) continue;
      const childPath = keyPath ? `${keyPath}.${key}` : String(key);
      yield* metadataStrings(child, childPath);
    }
  } else if (Array.isArray(value)) {
    for (const child of value) yield* metadataStrings(child, keyPath);
  }
}

// Edge/ontology results memoized per index object (WeakMap): a
// warm (MCP/library) process reuses them across calls; a rebuilt
// index is a new object and recomputes.
const EDGES_MEMO = new WeakMap();
const ONTOLOGIES_MEMO = new WeakMap();

// Node keys are strings: "id:<conceptId>" or "ext:<resourceIri>".
export function buildTypedEdges(index) {
  const cached = EDGES_MEMO.get(index);
  if (cached) return cached;
  const owners = new Map();
  for (const conceptId of pySorted([...index.documents.keys()])) {
    const document = index.documents.get(conceptId);
    if (!document.isConcept) continue;
    const resource = isDict(document.metadata)
      ? document.metadata.resource
      : undefined;
    if (typeof resource === "string") {
      if (!owners.has(resource)) owners.set(resource, []);
      owners.get(resource).push(conceptId);
    }
  }

  const seen = new Set();
  const edges = [];
  const add = (sourceId, targetKey, via) => {
    const stamp = `${sourceId}\0${targetKey}\0${via}`;
    if (seen.has(stamp)) return;
    seen.add(stamp);
    edges.push([sourceId, targetKey, via]);
  };
  for (const conceptId of pySorted([...index.documents.keys()])) {
    const document = index.documents.get(conceptId);
    if (!document.isConcept) continue;
    const metadata = isDict(document.metadata) ? document.metadata : dict();
    const ownResource = metadata.resource;
    for (const [value, keyPath] of metadataStrings(metadata)) {
      if (keyPath === "resource") continue;
      const targets = owners.get(value);
      if (targets) {
        for (const targetId of targets) {
          if (targetId !== conceptId) add(conceptId, `id:${targetId}`, keyPath);
        }
      } else if (isIri(value) && value !== ownResource) {
        add(conceptId, `ext:${value}`, keyPath);
      }
    }
    for (const link of index.forwardLinks[conceptId] ?? []) {
      const targetId = link.resolved_id;
      if (targetId && String(targetId) !== conceptId) {
        add(conceptId, `id:${String(targetId)}`, "body");
      }
    }
  }
  edges.sort(
    (a, b) =>
      pyCompare(a[0], b[0]) || pyCompare(a[1], b[1]) || pyCompare(a[2], b[2]),
  );
  EDGES_MEMO.set(index, edges);
  return edges;
}

function nodeRecord(index, key, distance, via) {
  const out = dict();
  if (key.startsWith("ext:")) {
    out.id = null;
    out.title = null;
    out.type = null;
    out.resource = key.slice(4);
    out.external = true;
  } else {
    const conceptId = key.slice(3);
    const document = index.documents.get(conceptId);
    const resource = isDict(document.metadata)
      ? document.metadata.resource
      : undefined;
    out.id = conceptId;
    out.title = document.title;
    out.type = document.type;
    out.resource = typeof resource === "string" ? resource : null;
    out.external = false;
  }
  out.distance = distance;
  out.via = via;
  return out;
}

export function closure(index, startId, direction, { depth = null, via = null } = {}) {
  if (depth !== null && depth !== undefined && depth < 0) {
    throw new PyValueError("depth must be >= 0");
  }
  const edges = buildTypedEdges(index);
  const edgeOk = (edgeVia) => {
    if (via && via.length > 0) return viaMatches(edgeVia, via);
    if (direction === "references") return true;
    return isParentVia(edgeVia);
  };
  const adjacency = new Map();
  const push = (from, to, edgeVia) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push([to, edgeVia]);
  };
  for (const [sourceId, targetKey, edgeVia] of edges) {
    if (!edgeOk(edgeVia)) continue;
    if (direction === "ancestors") push(`id:${sourceId}`, targetKey, edgeVia);
    else push(targetKey, `id:${sourceId}`, edgeVia);
  }

  const startKey = `id:${startId}`;
  const distances = new Map([[startKey, 0]]);
  const vias = new Map();
  let frontier = [startKey];
  let distance = 0;
  while (
    frontier.length > 0 &&
    (depth === null || depth === undefined || distance < depth)
  ) {
    const nextFrontier = [];
    for (const key of frontier) {
      for (const [neighbour, edgeVia] of adjacency.get(key) ?? []) {
        if (neighbour === startKey) continue;
        const known = distances.get(neighbour);
        if (known === undefined) {
          distances.set(neighbour, distance + 1);
          vias.set(neighbour, new Set([edgeVia]));
          nextFrontier.push(neighbour);
        } else if (known === distance + 1) {
          vias.get(neighbour).add(edgeVia);
        }
      }
    }
    frontier = nextFrontier;
    distance += 1;
  }

  const nodes = [];
  for (const [key, dist] of distances) {
    if (key === startKey) continue;
    nodes.push(nodeRecord(index, key, dist, pySorted([...(vias.get(key) ?? [])])));
  }
  nodes.sort(
    (a, b) =>
      a.distance - b.distance ||
      pyCompare(a.id ?? a.resource ?? "", b.id ?? b.resource ?? ""),
  );
  const out = dict();
  out.start = startId;
  out.count = nodes.length;
  out.nodes = nodes;
  return out;
}

// -- projection ------------------------------------------------------

export function parseFields(fields) {
  if (fields === null || fields === undefined) return null;
  const parts =
    typeof fields === "string"
      ? fields.split(",")
      : fields.map((part) => String(part));
  const parsed = parts.map((part) => part.trim()).filter(Boolean);
  if (parsed.length === 0) {
    throw new PyValueError("--fields must name at least one field");
  }
  return parsed;
}

export function projectRecord(record, fields) {
  const metadata = isDict(record.metadata) ? record.metadata : dict();
  const out = dict();
  for (const field of fields) {
    if (Object.hasOwn(record, field)) {
      out[field] = record[field];
    } else if (field.startsWith("metadata.")) {
      let value = metadata;
      for (const part of field.slice("metadata.".length).split(".")) {
        value = isDict(value) && Object.hasOwn(value, part) ? value[part] : null;
      }
      out[field] = value ?? null;
    } else if (Object.hasOwn(metadata, field)) {
      out[field] = metadata[field];
    } else {
      out[field] = null;
    }
  }
  return out;
}

export function projectRecords(records, fields = null, count = false, titlesOnly = false) {
  if (count) {
    const out = dict();
    out.count = records.length;
    return out;
  }
  if (titlesOnly) {
    return records.map((record) => {
      if (Object.hasOwn(record, "title")) return record.title ?? null;
      const metadata = isDict(record.metadata) ? record.metadata : dict();
      return metadata.title ?? null;
    });
  }
  if (fields) return records.map((record) => projectRecord(record, fields));
  return records;
}

export function shapeClosure(result, fields = null, count = false, titlesOnly = false) {
  if (count) {
    const out = dict();
    out.start = result.start;
    out.count = result.count;
    return out;
  }
  if (titlesOnly) {
    const out = dict();
    out.start = result.start;
    out.count = result.count;
    out.titles = result.nodes.map((node) => node.title ?? node.resource);
    return out;
  }
  if (fields) {
    const out = dict();
    out.start = result.start;
    out.count = result.count;
    out.nodes = result.nodes.map((node) => projectRecord(node, fields));
    return out;
  }
  return result;
}

// -- manifest / imports ----------------------------------------------

function norm(resource) {
  return resource.replace(/\/+$/, "");
}

function isImportsKey(key) {
  const segment = lastSegment(key);
  return segment === "imports" || segment.endsWith("-imports");
}

function importValues(metadata) {
  const values = new Set();
  const walk = (value, underImports) => {
    if (typeof value === "string") {
      if (underImports) values.add(value);
    } else if (isDict(value)) {
      for (const [key, child] of Object.entries(value)) {
        walk(child, underImports || isImportsKey(String(key)));
      }
    } else if (Array.isArray(value)) {
      for (const child of value) walk(child, underImports);
    }
  };
  walk(metadata, false);
  return values;
}

export function deriveOntologies(index) {
  const cachedOntologies = ONTOLOGIES_MEMO.get(index);
  if (cachedOntologies) return cachedOntologies;
  const conceptCounts = new Map();
  const typeCounts = new Map();
  const importsByResource = new Map();
  for (const conceptId of pySorted([...index.documents.keys()])) {
    const document = index.documents.get(conceptId);
    if (!document.isConcept) continue;
    const metadata = isDict(document.metadata) ? document.metadata : dict();
    let sources = metadata.sources ?? [];
    if (isDict(sources)) sources = [sources];
    if (!Array.isArray(sources)) continue;
    const ontologies = new Set();
    for (const entry of sources) {
      if (isDict(entry) && typeof entry.resource === "string") {
        ontologies.add(entry.resource);
      }
    }
    if (ontologies.size === 0) continue;
    const conceptImports = importValues(metadata);
    for (const resource of ontologies) {
      if (!conceptCounts.has(resource)) conceptCounts.set(resource, new Set());
      if (!conceptCounts.get(resource).has(conceptId)) {
        conceptCounts.get(resource).add(conceptId);
        if (!typeCounts.has(resource)) typeCounts.set(resource, new Map());
        const counts = typeCounts.get(resource);
        const typeName = document.type ?? "";
        counts.set(typeName, (counts.get(typeName) ?? 0) + 1);
      }
      if (!importsByResource.has(resource)) {
        importsByResource.set(resource, new Set());
      }
      for (const item of conceptImports) importsByResource.get(resource).add(item);
    }
  }

  const definedNorms = new Set([...conceptCounts.keys()].map(norm));
  const entries = pySorted([...conceptCounts.keys()]).map((resource) => {
    const declared = pySorted([...(importsByResource.get(resource) ?? [])]);
    const entry = dict();
    entry.resource = resource;
    entry.concept_count = conceptCounts.get(resource).size;
    const counts = dict();
    for (const typeName of pySorted([...(typeCounts.get(resource)?.keys() ?? [])])) {
      counts[typeName] = typeCounts.get(resource).get(typeName);
    }
    entry.type_counts = counts;
    entry.imports = declared;
    entry.external_imports = declared.filter(
      (item) => !definedNorms.has(norm(item)),
    );
    return entry;
  });
  ONTOLOGIES_MEMO.set(index, entries);
  return entries;
}

export function manifest(index, bundleInfo, { fields = null, count = false, titlesOnly = false } = {}) {
  const ontologies = deriveOntologies(index);
  const external = new Set();
  for (const entry of ontologies) {
    for (const item of entry.external_imports) external.add(norm(item));
  }
  const totals = dict();
  totals.concept_count = Object.keys(index.metadataIndex).length;
  totals.ontology_count = ontologies.length;
  totals.import_count = ontologies.reduce(
    (sum, entry) => sum + entry.imports.length,
    0,
  );
  totals.external_import_count = external.size;
  const out = dict();
  out.bundle_info = bundleInfo;
  out.ontologies = ontologies;
  out.totals = totals;
  if (ontologies.length === 0) {
    out.note =
      "no ontologies derived: no concept declares a " +
      "sources[].resource ontology IRI";
  }
  if (count) {
    const shaped = dict();
    shaped.count = ontologies.length;
    shaped.totals = totals;
    return shaped;
  }
  if (titlesOnly) {
    const shaped = dict();
    shaped.count = ontologies.length;
    shaped.titles = ontologies.map((entry) => entry.resource);
    return shaped;
  }
  if (fields) {
    out.ontologies = ontologies.map((entry) => projectRecord(entry, fields));
  }
  return out;
}

function importGraph(ontologies) {
  const defined = new Map(
    ontologies.map((entry) => [norm(entry.resource), entry.resource]),
  );
  const graph = new Map();
  for (const entry of ontologies) {
    const byNorm = new Map();
    for (const declared of entry.imports) {
      const key = norm(declared);
      if (defined.has(key)) {
        byNorm.set(key, [key, defined.get(key), false]);
      } else if (!byNorm.has(key) || declared < byNorm.get(key)[1]) {
        byNorm.set(key, [key, declared, true]);
      }
    }
    graph.set(
      entry.resource,
      pySorted([...byNorm.keys()]).map((key) => byNorm.get(key)),
    );
  }
  return graph;
}

function importClosureNodes(graph, startResource, transitive) {
  const startNorm = norm(startResource);
  const distances = new Map();
  let frontier = [[startResource, 0]];
  const seenDefined = new Set([startNorm]);
  while (frontier.length > 0) {
    const nextFrontier = [];
    for (const [resource, distance] of frontier) {
      for (const [key, display, external] of graph.get(resource) ?? []) {
        if (key === startNorm || distances.has(key)) continue;
        distances.set(key, [distance + 1, display, external]);
        if (transitive && !external && !seenDefined.has(key)) {
          seenDefined.add(key);
          nextFrontier.push([display, distance + 1]);
        }
      }
    }
    frontier = nextFrontier;
  }
  const nodes = [...distances.values()].map(([distance, display, external]) => {
    const node = dict();
    node.resource = display;
    node.external = external;
    node.distance = distance;
    return node;
  });
  nodes.sort(
    (a, b) => a.distance - b.distance || pyCompare(a.resource, b.resource),
  );
  return nodes;
}

function shapeImports(result, count, titlesOnly, fields = null) {
  if (count) {
    const out = dict();
    for (const [key, value] of Object.entries(result)) {
      if (key !== "ontologies") out[key] = value;
    }
    return out;
  }
  if (titlesOnly) {
    const out = dict();
    for (const [key, value] of Object.entries(result)) {
      if (key !== "ontologies") out[key] = value;
    }
    out.titles = result.ontologies.map((entry) => entry.resource);
    return out;
  }
  if (fields) {
    const out = dict();
    for (const [key, value] of Object.entries(result)) {
      out[key] =
        key === "ontologies"
          ? value.map((entry) => projectRecord(entry, fields))
          : value;
    }
    return out;
  }
  return result;
}

export function imports(
  index,
  selector = null,
  { transitive = false, count = false, titlesOnly = false, fields = null } = {},
) {
  const ontologies = deriveOntologies(index);
  const graph = importGraph(ontologies);

  if (selector === null || selector === undefined) {
    const entries = ontologies.map((entry) => {
      const shaped = dict();
      shaped.resource = entry.resource;
      shaped.external = false;
      shaped.concept_count = entry.concept_count;
      shaped.type_counts = entry.type_counts;
      shaped.imports = entry.imports;
      shaped.external_imports = entry.external_imports;
      if (transitive) {
        const closureNodes = importClosureNodes(graph, entry.resource, true);
        shaped.closure_count = closureNodes.length;
        shaped.closure = closureNodes;
      }
      return shaped;
    });
    const result = dict();
    result.closure = transitive;
    result.count = entries.length;
    result.ontologies = entries;
    return shapeImports(result, count, titlesOnly, fields);
  }

  const defined = new Map(
    ontologies.map((entry) => [norm(entry.resource), entry.resource]),
  );
  const externalDisplay = new Map();
  for (const entry of ontologies) {
    for (const declared of entry.external_imports) {
      const key = norm(declared);
      if (!externalDisplay.has(key) || declared < externalDisplay.get(key)) {
        externalDisplay.set(key, declared);
      }
    }
  }
  const candidates = pySorted([
    ...new Set([...defined.values(), ...externalDisplay.values()]),
  ]);

  let selected = null;
  let selectedExternal = false;
  if (defined.has(norm(selector))) {
    selected = defined.get(norm(selector));
  } else if (externalDisplay.has(norm(selector))) {
    selected = externalDisplay.get(norm(selector));
    selectedExternal = true;
  } else {
    const matches = candidates.filter((item) => item.includes(selector));
    if (matches.length === 1) {
      selected = matches[0];
      selectedExternal = !defined.has(norm(selected));
    } else if (matches.length > 1) {
      throw new PyValueError(
        `Ambiguous ontology selector ${pyRepr(selector)}: ` +
          `matches ${matches.join(", ")}`,
      );
    } else {
      throw new PyValueError(`Unknown ontology: ${selector}`);
    }
  }

  if (selectedExternal) {
    const result = dict();
    result.selector = selected;
    result.external = true;
    result.closure = transitive;
    result.count = 0;
    result.ontologies = [];
    result.note =
      "external ontology: its imports are not defined in this bundle";
    return shapeImports(result, count, titlesOnly, fields);
  }

  const nodes = importClosureNodes(graph, selected, transitive);
  const result = dict();
  result.selector = selected;
  result.external = false;
  result.closure = transitive;
  result.count = nodes.length;
  result.ontologies = nodes;
  return shapeImports(result, count, titlesOnly, fields);
}
