"""Typed-edge closure, projection, and ontology manifest/imports.

Domain-generic graph surface over a bundle index:

* A typed edge exists when a string value anywhere in a concept's
  frontmatter metadata (walked recursively; list items keep the key
  path of the list) is exactly another concept's ``resource`` IRI.
  The edge's ``via`` is that key path (e.g. ``x-acme-subclass-of``).
  The concept's own ``resource`` key and the provenance subtrees
  ``sources`` / ``generated`` / ``verified`` never create edges, and
  self-loops are dropped. Body links are edges with ``via="body"``
  (the existing ``forward_links`` ``resolved_id``). An IRI-looking
  metadata value that matches no concept in the bundle becomes an
  external node ``{id: null, resource, external: true}`` so chain
  tops outside the bundle are preserved instead of silently cut.
* ``ancestors`` / ``descendants`` walk parent edges transitively.
  By default a parent edge is one whose key path's last segment
  ends with ``subclass-of`` / ``subproperty-of`` or equals
  ``parent`` / ``parents`` / ``broader``; ``via`` overrides that set
  (exact key path, or suffix match on the last segment, so
  ``subclass-of`` matches ``x-acme-subclass-of``).
* ``references`` is the incoming-edge view over *all* edge types
  (typed + body), depth 1 by default: the distinct concepts that
  directly reference the start concept, deduplicated, each with the
  sorted ``via`` list it references through. This is the defined
  semantics for "which concepts reference X".
* ``manifest`` / ``imports`` derive ontologies from concepts'
  ``sources[].resource`` grouping; an ontology's imports are the
  union of metadata string values under keys ending ``-imports``
  (or exactly ``imports``). Import IRIs are matched to defined
  ontologies ignoring a trailing slash (bundles commonly declare
  ``.../Ontology/`` imports against a ``.../Ontology`` source);
  unmatched imports are external ontologies and closure stops
  there. Counts exclude the start ontology itself.

All outputs are deterministic: nodes sorted by (distance, id),
ontologies and imports sorted by resource.
"""

from __future__ import annotations

import re
from typing import Any

_PROVENANCE_KEYS = {"sources", "generated", "verified"}
_PARENT_SEGMENTS = {"parent", "parents", "broader"}
_PARENT_SUFFIXES = ("subclass-of", "subproperty-of")
_IRI_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:(//|[^/\s])\S*$")


def _is_iri(value: str) -> bool:
    return bool(_IRI_RE.match(value)) and " " not in value


def _last_segment(via: str) -> str:
    return via.rsplit(".", 1)[-1]


def is_parent_via(via: str) -> bool:
    segment = _last_segment(via)
    return segment in _PARENT_SEGMENTS or segment.endswith(_PARENT_SUFFIXES)


def via_matches(via: str, filters: list[str]) -> bool:
    segment = _last_segment(via)
    for wanted in filters:
        if via == wanted or via.endswith("." + wanted):
            return True
        if segment == wanted or segment.endswith("-" + wanted):
            return True
    return False


def _metadata_strings(value: Any, key_path: str = ""):
    """Yield (string, key_path) for every string in metadata,
    skipping provenance subtrees at the top level."""
    if isinstance(value, str):
        yield value, key_path
    elif isinstance(value, dict):
        for key, child in value.items():
            if not key_path and str(key) in _PROVENANCE_KEYS:
                continue
            child_path = f"{key_path}.{key}" if key_path else str(key)
            yield from _metadata_strings(child, child_path)
    elif isinstance(value, list):
        for child in value:
            yield from _metadata_strings(child, key_path)


def build_typed_edges(index: Any) -> list[tuple[str, tuple[str, str], str]]:
    """All typed + body edges as (source_id, target_key, via).

    target_key is ("id", concept_id) for in-bundle concepts or
    ("ext", resource_iri) for external IRI targets. Deduplicated
    and sorted for determinism. Memoized on the index object: a
    warm (MCP/library) process reuses the edge list across calls;
    a rebuilt index is a new object and recomputes.
    """
    cached = getattr(index, "_typed_edges_cache", None)
    if cached is not None:
        return cached
    owners: dict[str, list[str]] = {}
    for concept_id in sorted(index.documents):
        document = index.documents[concept_id]
        if not document.is_concept:
            continue
        resource = document.metadata.get("resource")
        if isinstance(resource, str):
            owners.setdefault(resource, []).append(concept_id)

    edges: set[tuple[str, tuple[str, str], str]] = set()
    for concept_id in sorted(index.documents):
        document = index.documents[concept_id]
        if not document.is_concept:
            continue
        own_resource = document.metadata.get("resource")
        for value, key_path in _metadata_strings(document.metadata):
            if key_path == "resource":
                continue
            targets = owners.get(value)
            if targets:
                for target_id in targets:
                    if target_id != concept_id:
                        edges.add((concept_id, ("id", target_id), key_path))
            elif _is_iri(value) and value != own_resource:
                edges.add((concept_id, ("ext", value), key_path))
        for link in index.forward_links.get(concept_id, []):
            target_id = link.get("resolved_id")
            if target_id and str(target_id) != concept_id:
                edges.add((concept_id, ("id", str(target_id)), "body"))
    result = sorted(edges)
    index._typed_edges_cache = result
    return result


def _node(index: Any, key: tuple[str, str], distance: int, via: list[str]) -> dict[str, Any]:
    kind, value = key
    if kind == "ext":
        return {
            "id": None,
            "title": None,
            "type": None,
            "resource": value,
            "external": True,
            "distance": distance,
            "via": via,
        }
    document = index.documents[value]
    resource = document.metadata.get("resource")
    return {
        "id": value,
        "title": document.title,
        "type": document.type,
        "resource": resource if isinstance(resource, str) else None,
        "external": False,
        "distance": distance,
        "via": via,
    }


def closure(
    index: Any,
    start_id: str,
    direction: str,
    depth: int | None = None,
    via: list[str] | None = None,
) -> dict[str, Any]:
    """Transitive closure from ``start_id``.

    direction: "ancestors" (outgoing parent edges), "descendants"
    (incoming parent edges), or "references" (incoming edges of all
    types). ``via`` overrides the parent-edge set for
    ancestors/descendants and filters references. ``depth=None``
    means unlimited.
    """
    if depth is not None and depth < 0:
        raise ValueError("depth must be >= 0")
    edges = build_typed_edges(index)

    def edge_ok(edge_via: str) -> bool:
        if via:
            return via_matches(edge_via, via)
        if direction == "references":
            return True
        return is_parent_via(edge_via)

    # adjacency: node key -> list of (neighbour key, via)
    adjacency: dict[tuple[str, str], list[tuple[tuple[str, str], str]]] = {}
    for source_id, target_key, edge_via in edges:
        if not edge_ok(edge_via):
            continue
        if direction == "ancestors":
            adjacency.setdefault(("id", source_id), []).append((target_key, edge_via))
        else:  # descendants / references walk incoming edges
            adjacency.setdefault(target_key, []).append((("id", source_id), edge_via))

    start_key = ("id", start_id)
    distances: dict[tuple[str, str], int] = {start_key: 0}
    vias: dict[tuple[str, str], set[str]] = {}
    frontier = [start_key]
    distance = 0
    while frontier and (depth is None or distance < depth):
        next_frontier: list[tuple[str, str]] = []
        for key in frontier:
            for neighbour, edge_via in adjacency.get(key, []):
                if neighbour == start_key:
                    continue
                known = distances.get(neighbour)
                if known is None:
                    distances[neighbour] = distance + 1
                    vias[neighbour] = {edge_via}
                    next_frontier.append(neighbour)
                elif known == distance + 1:
                    vias[neighbour].add(edge_via)
        frontier = next_frontier
        distance += 1

    nodes = [
        _node(index, key, dist, sorted(vias.get(key, set())))
        for key, dist in distances.items()
        if key != start_key
    ]
    nodes.sort(key=lambda node: (node["distance"], node["id"] or node["resource"] or ""))
    return {"start": start_id, "count": len(nodes), "nodes": nodes}


# -- projection ------------------------------------------------------


def parse_fields(fields: str | list[str] | None) -> list[str] | None:
    if fields is None:
        return None
    if isinstance(fields, str):
        parsed = [part.strip() for part in fields.split(",") if part.strip()]
    else:
        parsed = [str(part).strip() for part in fields if str(part).strip()]
    if not parsed:
        raise ValueError("--fields must name at least one field")
    return parsed


def project_record(record: dict[str, Any], fields: list[str]) -> dict[str, Any]:
    """Pick ``fields`` from a record: top-level keys first, then
    ``metadata.<key>`` paths, then a bare metadata key fallback.
    Unknown fields project to null (deterministic, never an error)."""
    metadata = record.get("metadata") if isinstance(record.get("metadata"), dict) else {}
    out: dict[str, Any] = {}
    for field in fields:
        if field in record:
            out[field] = record[field]
        elif field.startswith("metadata."):
            value: Any = metadata
            for part in field[len("metadata."):].split("."):
                value = value.get(part) if isinstance(value, dict) else None
            out[field] = value
        elif field in metadata:
            out[field] = metadata[field]
        else:
            out[field] = None
    return out


def project_records(
    records: list[dict[str, Any]],
    fields: list[str] | None = None,
    count: bool = False,
    titles_only: bool = False,
) -> Any:
    """Shape a record list. Precedence: count > titles_only > fields."""
    if count:
        return {"count": len(records)}
    if titles_only:
        titles = []
        for record in records:
            metadata = record.get("metadata") if isinstance(record.get("metadata"), dict) else {}
            titles.append(record.get("title", metadata.get("title")))
        return titles
    if fields:
        return [project_record(record, fields) for record in records]
    return records


def shape_closure(
    result: dict[str, Any],
    fields: list[str] | None = None,
    count: bool = False,
    titles_only: bool = False,
) -> dict[str, Any]:
    """Shape a closure envelope. Precedence: count > titles_only > fields."""
    if count:
        return {"start": result["start"], "count": result["count"]}
    if titles_only:
        return {
            "start": result["start"],
            "count": result["count"],
            "titles": [
                node["title"] if node["title"] is not None else node["resource"]
                for node in result["nodes"]
            ],
        }
    if fields:
        return {
            "start": result["start"],
            "count": result["count"],
            "nodes": [project_record(node, fields) for node in result["nodes"]],
        }
    return result


# -- manifest / imports ----------------------------------------------


def _norm(resource: str) -> str:
    return resource.rstrip("/")


def _is_imports_key(key: str) -> bool:
    segment = _last_segment(key)
    return segment == "imports" or segment.endswith("-imports")


def _import_values(metadata: dict[str, Any]) -> set[str]:
    values: set[str] = set()

    def walk(value: Any, under_imports: bool) -> None:
        if isinstance(value, str):
            if under_imports:
                values.add(value)
        elif isinstance(value, dict):
            for key, child in value.items():
                walk(child, under_imports or _is_imports_key(str(key)))
        elif isinstance(value, list):
            for child in value:
                walk(child, under_imports)

    walk(metadata, False)
    return values


def derive_ontologies(index: Any) -> list[dict[str, Any]]:
    """Ontology entries derived from sources[].resource grouping.
    Memoized on the index object, like build_typed_edges."""
    cached = getattr(index, "_ontologies_cache", None)
    if cached is not None:
        return cached
    concept_counts: dict[str, set[str]] = {}
    type_counts: dict[str, dict[str, int]] = {}
    imports: dict[str, set[str]] = {}
    for concept_id in sorted(index.documents):
        document = index.documents[concept_id]
        if not document.is_concept:
            continue
        sources = document.metadata.get("sources", [])
        if isinstance(sources, dict):
            sources = [sources]
        if not isinstance(sources, list):
            continue
        ontologies = {
            entry["resource"]
            for entry in sources
            if isinstance(entry, dict) and isinstance(entry.get("resource"), str)
        }
        if not ontologies:
            continue
        concept_imports = _import_values(document.metadata)
        for resource in ontologies:
            if concept_id not in concept_counts.setdefault(resource, set()):
                concept_counts[resource].add(concept_id)
                type_name = document.type or ""
                counts = type_counts.setdefault(resource, {})
                counts[type_name] = counts.get(type_name, 0) + 1
            imports.setdefault(resource, set()).update(concept_imports)

    defined_norms = {_norm(resource) for resource in concept_counts}
    entries = []
    for resource in sorted(concept_counts):
        declared = sorted(imports.get(resource, set()))
        entries.append(
            {
                "resource": resource,
                "concept_count": len(concept_counts[resource]),
                "type_counts": dict(sorted(type_counts.get(resource, {}).items())),
                "imports": declared,
                "external_imports": [
                    item for item in declared if _norm(item) not in defined_norms
                ],
            }
        )
    index._ontologies_cache = entries
    return entries


def manifest(
    index: Any,
    bundle_info: dict[str, Any],
    fields: list[str] | None = None,
    count: bool = False,
    titles_only: bool = False,
) -> dict[str, Any]:
    ontologies = derive_ontologies(index)
    external = {
        _norm(item) for entry in ontologies for item in entry["external_imports"]
    }
    result: dict[str, Any] = {
        "bundle_info": bundle_info,
        "ontologies": ontologies,
        "totals": {
            "concept_count": len(index.metadata_index),
            "ontology_count": len(ontologies),
            "import_count": sum(len(entry["imports"]) for entry in ontologies),
            "external_import_count": len(external),
        },
    }
    if not ontologies:
        result["note"] = (
            "no ontologies derived: no concept declares a "
            "sources[].resource ontology IRI"
        )
    if count:
        return {"count": len(ontologies), "totals": result["totals"]}
    if titles_only:
        return {
            "count": len(ontologies),
            "titles": [entry["resource"] for entry in ontologies],
        }
    if fields:
        result = {**result, "ontologies": [project_record(e, fields) for e in ontologies]}
    return result


def _import_graph(
    ontologies: list[dict[str, Any]],
) -> dict[str, list[tuple[str, str, bool]]]:
    """Defined ontology resource -> [(norm, display, external)].

    Display is the defined ontology's resource when the import
    matches one (trailing slash ignored), else the declared import
    IRI. Deduplicated by normalized IRI."""
    defined = {_norm(entry["resource"]): entry["resource"] for entry in ontologies}
    graph: dict[str, list[tuple[str, str, bool]]] = {}
    for entry in ontologies:
        by_norm: dict[str, tuple[str, str, bool]] = {}
        for declared in entry["imports"]:
            norm = _norm(declared)
            if norm in defined:
                by_norm[norm] = (norm, defined[norm], False)
            elif norm not in by_norm or declared < by_norm[norm][1]:
                by_norm[norm] = (norm, declared, True)
        graph[entry["resource"]] = [by_norm[norm] for norm in sorted(by_norm)]
    return graph


def _import_closure_nodes(
    graph: dict[str, list[tuple[str, str, bool]]],
    start_resource: str,
    transitive: bool,
) -> list[dict[str, Any]]:
    start_norm = _norm(start_resource)
    distances: dict[str, tuple[int, str, bool]] = {}
    frontier = [(start_resource, 0)]
    seen_defined = {start_norm}
    while frontier:
        next_frontier: list[tuple[str, int]] = []
        for resource, distance in frontier:
            for norm, display, external in graph.get(resource, []):
                if norm == start_norm or norm in distances:
                    continue
                distances[norm] = (distance + 1, display, external)
                if transitive and not external and norm not in seen_defined:
                    seen_defined.add(norm)
                    next_frontier.append((display, distance + 1))
        frontier = next_frontier
    nodes = [
        {"resource": display, "external": external, "distance": distance}
        for distance, display, external in distances.values()
    ]
    nodes.sort(key=lambda node: (node["distance"], node["resource"]))
    return nodes


def imports(
    index: Any,
    selector: str | None = None,
    transitive: bool = False,
    count: bool = False,
    titles_only: bool = False,
    fields: list[str] | None = None,
) -> dict[str, Any]:
    ontologies = derive_ontologies(index)
    graph = _import_graph(ontologies)

    if selector is None:
        entries = []
        for entry in ontologies:
            shaped = {
                "resource": entry["resource"],
                "external": False,
                "concept_count": entry["concept_count"],
                "type_counts": entry["type_counts"],
                "imports": entry["imports"],
                "external_imports": entry["external_imports"],
            }
            if transitive:
                closure_nodes = _import_closure_nodes(graph, entry["resource"], True)
                shaped["closure_count"] = len(closure_nodes)
                shaped["closure"] = closure_nodes
            entries.append(shaped)
        result: dict[str, Any] = {
            "closure": transitive,
            "count": len(entries),
            "ontologies": entries,
        }
        return _shape_imports(result, count, titles_only, fields)

    # Selector resolution: exact (trailing slash ignored) wins, else
    # unique substring match over defined + external ontologies.
    defined = {_norm(entry["resource"]): entry["resource"] for entry in ontologies}
    external_display: dict[str, str] = {}
    for entry in ontologies:
        for declared in entry["external_imports"]:
            norm = _norm(declared)
            if norm not in external_display or declared < external_display[norm]:
                external_display[norm] = declared
    candidates = sorted(set(defined.values()) | set(external_display.values()))

    selected: str | None = None
    selected_external = False
    if _norm(selector) in defined:
        selected = defined[_norm(selector)]
    elif _norm(selector) in external_display:
        selected = external_display[_norm(selector)]
        selected_external = True
    else:
        matches = [item for item in candidates if selector in item]
        if len(matches) == 1:
            selected = matches[0]
            selected_external = _norm(selected) not in defined
        elif len(matches) > 1:
            raise ValueError(
                f"Ambiguous ontology selector {selector!r}: "
                f"matches {', '.join(matches)}"
            )
        else:
            raise ValueError(f"Unknown ontology: {selector}")

    if selected_external:
        result = {
            "selector": selected,
            "external": True,
            "closure": transitive,
            "count": 0,
            "ontologies": [],
            "note": "external ontology: its imports are not defined in this bundle",
        }
        return _shape_imports(result, count, titles_only, fields)

    nodes = _import_closure_nodes(graph, selected, transitive)
    result = {
        "selector": selected,
        "external": False,
        "closure": transitive,
        "count": len(nodes),
        "ontologies": nodes,
    }
    return _shape_imports(result, count, titles_only, fields)


def _shape_imports(
    result: dict[str, Any],
    count: bool,
    titles_only: bool,
    fields: list[str] | None = None,
) -> dict[str, Any]:
    if count:
        return {key: value for key, value in result.items() if key != "ontologies"}
    if titles_only:
        shaped = {key: value for key, value in result.items() if key != "ontologies"}
        shaped["titles"] = [entry["resource"] for entry in result["ontologies"]]
        return shaped
    if fields:
        return {
            **result,
            "ontologies": [project_record(e, fields) for e in result["ontologies"]],
        }
    return result
