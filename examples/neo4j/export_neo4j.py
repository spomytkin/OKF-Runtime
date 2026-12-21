#!/usr/bin/env python3
"""Export an OKF bundle to a Neo4j-loadable Cypher script.

The bundle (markdown + frontmatter in git) is the source of truth; the
Neo4j graph this script derives from it is a disposable query index.
Re-running the export and reloading is always safe: nodes and edges are
written with MERGE, so re-import is idempotent. Pass --prune to make the
graph an exact mirror (stale managed nodes/edges are deleted).

Graph model
-----------
Nodes:
  (:Concept  {id, path, title, type, resource, description, status,
              stale_after, trust_tier, tags, verified_by, verified_at,
              generated_by, generated_at, source_ids, source_resources,
              ...scalar/list extension fields, e.g. x_fibo_restrictions})
  (:External {iri, name})    -- IRI targets with no concept in the bundle
                                (e.g. OMG Commons superclasses, datatypes)
  (:Ontology {iri, name, title, has_concepts})
                                -- defining sources and import targets
  (:Bundle   {id, title, okf_version, stale_after, concept_count, ...})

Edges (derived generically from frontmatter; see FIELD_EDGE_TYPES):
  SUBCLASS_OF / SUBPROPERTY_OF / DOMAIN / RANGE / INVERSE_OF /
  EQUIVALENT_TO / DISJOINT_WITH   from *-subclass-of style IRI fields
  REFERENCES {via}                from *-filler-iris, any other IRI-valued
                                  field, and body links (via="body-link")
  DEFINED_IN                      concept -> its sources[] resource
  IMPORTS                         defining ontology -> *-imports targets
  SUPERSEDED_BY                   from the superseded_by path field

Trust metadata (trust_tier / status / stale_after / verified / generated /
sources) is carried as node properties: it is computed by the bundle
producer and exists nowhere in a raw ontology import, so the derived
graph keeps it queryable instead of dropping it.

Parsing uses okf_runtime (scanner + parser, incl. trust derivation) when
importable -- run from a clone of this repo or `pip install okf-runtime`.
Otherwise a small built-in frontmatter parser (the YAML subset OKF
frontmatter uses) is used, so this file also works standalone:
copy it anywhere and run it with plain Python 3.10+. No third-party
dependencies either way, so no Bolt driver is needed.

Loading: `--load-url` posts parameterized statements to Neo4j's HTTP
Query API using only the standard library -- the fast path (seconds at
ontology scale; password read from an environment variable, never a CLI
argument). Without it, the script emits a Cypher file for cypher-shell
or inspection; literal-UNWIND chunks parse far slower than parameters,
so prefer --load-url for large bundles (see docs/NEO4J.md).

Usage:
  NEO4J_PASSWORD=... python3 examples/neo4j/export_neo4j.py <bundle-dir> \\
      --load-url http://localhost:7474
  python3 examples/neo4j/export_neo4j.py <bundle-dir> --out bundle.cypher
  cypher-shell -u neo4j -p <password> -f bundle.cypher
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import posixpath
import re
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

RESERVED_FILENAMES = {"index.md", "log.md"}
IRI_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://\S+$|^urn:\S+$")
LINK_RE = re.compile(r"(?<!!)\[([^\]]+)\]\(((?:<[^>]*>|[^)])+)\)")
SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")

# Frontmatter key suffix -> relationship type. Keys are matched by suffix
# so vendor extension fields work without code changes: `x-fibo-subclass-of`,
# `x-acme-subclass-of` and plain `subclass-of` all become SUBCLASS_OF.
# Order matters: longer suffixes first.
FIELD_EDGE_TYPES: list[tuple[str, str]] = [
    ("subclass-of", "SUBCLASS_OF"),
    ("subproperty-of", "SUBPROPERTY_OF"),
    ("inverse-of", "INVERSE_OF"),
    ("equivalent-property", "EQUIVALENT_TO"),
    ("equivalent-class", "EQUIVALENT_TO"),
    ("equivalent-to", "EQUIVALENT_TO"),
    ("disjoint-with", "DISJOINT_WITH"),
    ("filler-iris", "REFERENCES"),
    ("fillers", "REFERENCES"),
    ("domain", "DOMAIN"),
    ("range", "RANGE"),
]
IMPORTS_SUFFIX = "imports"
# Frontmatter keys handled explicitly; never copied verbatim as properties
# and never treated as generic IRI references.
HANDLED_KEYS = {
    "type", "title", "description", "resource", "tags", "sources",
    "generated", "verified", "status", "stale_after", "superseded_by",
}
MANAGED_EDGE_TYPES = [
    "SUBCLASS_OF", "SUBPROPERTY_OF", "DOMAIN", "RANGE", "INVERSE_OF",
    "EQUIVALENT_TO", "DISJOINT_WITH", "REFERENCES", "DEFINED_IN",
    "IMPORTS", "SUPERSEDED_BY",
]


@dataclass
class ConceptRecord:
    concept_id: str
    path: str  # bundle-relative posix path
    metadata: dict[str, Any]
    body: str
    # (target, is_external, resolved_bundle_relative_path_or_None)
    links: list[tuple[str, bool, str | None]] = field(default_factory=list)
    trust_tier: str = "unverified"
    status: str = "stable"
    superseded_by_id: str | None = None


@dataclass
class GraphData:
    bundle: dict[str, Any]
    concepts: list[dict[str, Any]]          # property dicts, sorted by id
    externals: list[dict[str, Any]]         # property dicts, sorted by iri
    ontologies: list[dict[str, Any]]        # property dicts, sorted by iri
    edges: list[dict[str, Any]]             # sorted, deduplicated
    summary: dict[str, Any]


# --------------------------------------------------------------------------
# Bundle loading: okf_runtime when available, built-in fallback otherwise.
# --------------------------------------------------------------------------

def load_bundle(root: Path, parser: str = "auto") -> tuple[list[ConceptRecord], dict[str, Any], int, str]:
    """Return (concepts, bundle_index_metadata, skipped_non_concepts, parser_used)."""
    if parser in ("auto", "runtime"):
        try:
            return (*_load_with_runtime(root), "okf_runtime")
        except ImportError:
            if parser == "runtime":
                raise
    return (*_load_with_fallback(root), "builtin-fallback")


def _load_with_runtime(root: Path) -> tuple[list[ConceptRecord], dict[str, Any], int]:
    from okf_runtime.parser import parse_documents
    from okf_runtime.scanner import scan_markdown

    documents = parse_documents(scan_markdown(root), root)
    records: list[ConceptRecord] = []
    bundle_meta: dict[str, Any] = {}
    skipped = 0
    for doc in documents.values():
        if doc.relative_path == "index.md":
            bundle_meta = dict(doc.metadata)
        if doc.is_reserved:
            continue
        if not doc.is_concept:
            skipped += 1
            continue
        records.append(ConceptRecord(
            concept_id=doc.concept_id,
            path=doc.relative_path,
            metadata=dict(doc.metadata),
            body=doc.body,
            links=[(link.target, link.is_external, link.resolved_path) for link in doc.links],
            trust_tier=doc.trust_tier,
            status=doc.status,
            superseded_by_id=doc.trust.superseded_by_id,
        ))
    records.sort(key=lambda r: r.concept_id)
    return records, bundle_meta, skipped


def _load_with_fallback(root: Path) -> tuple[list[ConceptRecord], dict[str, Any], int]:
    records: list[ConceptRecord] = []
    bundle_meta: dict[str, Any] = {}
    skipped = 0
    for path in sorted(root.rglob("*.md")):
        rel_parts = path.relative_to(root).parts
        if any(part.startswith(".") or part == "__pycache__" for part in rel_parts):
            continue
        rel = path.relative_to(root).as_posix()
        metadata, body = split_frontmatter(path.read_text(encoding="utf-8"))
        if rel == "index.md":
            bundle_meta = metadata
        if Path(rel).name in RESERVED_FILENAMES:
            continue
        if not str(metadata.get("type", "")).strip():
            skipped += 1
            continue
        records.append(ConceptRecord(
            concept_id=rel[:-3],
            path=rel,
            metadata=metadata,
            body=body,
            links=_fallback_links(body, rel),
            trust_tier=_fallback_trust_tier(metadata),
            status=str(metadata.get("status") or "stable"),
            superseded_by_id=_fallback_superseded_by(metadata, rel),
        ))
    records.sort(key=lambda r: r.concept_id)
    return records, bundle_meta, skipped


def _fallback_links(body: str, source_rel: str) -> list[tuple[str, bool, str | None]]:
    links: list[tuple[str, bool, str | None]] = []
    for _text, raw in LINK_RE.findall(body):
        target = raw.strip()
        if target.startswith("<") and ">" in target:
            target = target[1:target.index(">")]
        else:
            target = target.split(maxsplit=1)[0] if target else ""
        target = target.split("#", 1)[0]
        if not target:
            continue
        if SCHEME_RE.match(target):
            links.append((target, True, None))
        else:
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(source_rel), target))
            links.append((target, False, resolved))
    return links


def _fallback_trust_tier(metadata: dict[str, Any]) -> str:
    """Mirror okf_runtime's derivation: verified at/after generation counts."""
    generated = metadata.get("generated") if isinstance(metadata.get("generated"), dict) else {}
    generated_at = str(generated.get("at")) if generated.get("at") else None
    verified = metadata.get("verified") or []
    if isinstance(verified, dict):
        verified = [verified]
    current = []
    for event in verified if isinstance(verified, list) else []:
        if not isinstance(event, dict) or not event.get("by"):
            continue
        at = str(event["at"]) if event.get("at") else None
        if at is None:
            continue  # runtime ignores verified entries without `at`
        if generated_at is None or at >= generated_at:
            current.append(str(event["by"]))
    if not current:
        return "unverified"
    if any(by.startswith("human:") for by in current):
        return "human-reviewed"
    return "machine-confirmed"


def _fallback_superseded_by(metadata: dict[str, Any], source_rel: str) -> str | None:
    value = metadata.get("superseded_by")
    if not isinstance(value, str) or not value or SCHEME_RE.match(value):
        return None
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(source_rel), value.split("#", 1)[0]))
    return resolved[:-3] if resolved.endswith(".md") else resolved


# --- Built-in frontmatter parser (YAML subset used by OKF frontmatter) ---

def split_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    for index, line in enumerate(lines[1:], start=1):
        if line.strip() == "---":
            return parse_frontmatter("\n".join(lines[1:index])), "\n".join(lines[index + 1:])
    return {}, text


def parse_frontmatter(text: str) -> dict[str, Any]:
    lines = [
        (len(raw) - len(raw.lstrip(" ")), raw.strip())
        for raw in text.splitlines()
        if raw.strip() and not raw.lstrip().startswith("#")
    ]
    if not lines:
        return {}
    value, _ = _parse_block(lines, 0, lines[0][0])
    return value if isinstance(value, dict) else {}


def _parse_block(lines: list[tuple[int, str]], index: int, indent: int) -> tuple[Any, int]:
    is_list = lines[index][1].startswith("- ") or lines[index][1] == "-"
    result: Any = [] if is_list else {}
    while index < len(lines):
        line_indent, content = lines[index]
        if line_indent != indent:
            break
        if is_list:
            if not (content.startswith("- ") or content == "-"):
                break
            item = content[1:].strip()
            index += 1
            if not item:
                if index < len(lines) and lines[index][0] > indent:
                    value, index = _parse_block(lines, index, lines[index][0])
                    result.append(value)
                else:
                    result.append(None)
                continue
            if item.startswith("{") and item.endswith("}"):
                result.append(_parse_value(item))
                continue
            key_value = _split_key(item)
            if key_value is None:
                result.append(_parse_value(item))
                continue
            key, raw_value = key_value
            mapping: dict[str, Any] = {}
            if raw_value:
                mapping[key] = _parse_value(raw_value)
            elif index < len(lines) and lines[index][0] > indent:
                mapping[key], index = _parse_block(lines, index, lines[index][0])
            else:
                mapping[key] = []
            if index < len(lines) and lines[index][0] > indent:
                siblings, index = _parse_block(lines, index, lines[index][0])
                if isinstance(siblings, dict):
                    mapping.update(siblings)
            result.append(mapping)
            continue
        if content.startswith("- ") or content == "-":
            break
        key_value = _split_key(content)
        if key_value is None:
            index += 1
            continue
        key, raw_value = key_value
        index += 1
        if raw_value:
            value = _parse_value(raw_value)
            if index < len(lines) and lines[index][0] > indent and not isinstance(value, (dict, list)):
                continuation = []
                while index < len(lines) and lines[index][0] > indent:
                    continuation.append(lines[index][1])
                    index += 1
                value = " ".join([str(value), *continuation])
            result[key] = value
        elif index < len(lines) and (
            lines[index][0] > indent or lines[index][1].startswith("- ") or lines[index][1] == "-"
        ):
            result[key], index = _parse_block(lines, index, lines[index][0])
        else:
            result[key] = []
    return result, index


def _split_key(content: str) -> tuple[str, str] | None:
    quote: str | None = None
    for index, char in enumerate(content):
        if char in {"'", '"'}:
            quote = None if quote == char else char if quote is None else quote
        elif char == ":" and quote is None:
            return content[:index].strip(), content[index + 1:].strip()
    return None


def _parse_value(value: str) -> Any:
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        return [_parse_value(part.strip()) for part in _split_inline(inner)] if inner else []
    if value.startswith("{") and value.endswith("}"):
        inner = value[1:-1].strip()
        mapping: dict[str, Any] = {}
        for part in _split_inline(inner) if inner else []:
            key_value = _split_key(part.strip())
            if key_value is None:
                return _parse_scalar(value)
            mapping[key_value[0]] = _parse_value(key_value[1])
        return mapping
    return _parse_scalar(value)


def _split_inline(inner: str) -> list[str]:
    parts, current, quote = [], [], None
    for char in inner:
        if char in {"'", '"'}:
            quote = None if quote == char else char if quote is None else quote
        if char == "," and quote is None:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    parts.append("".join(current))
    return parts


def _parse_scalar(value: str) -> Any:
    if value in {"null", "Null", "NULL", "~"}:
        return None
    if value in {"true", "True", "TRUE"}:
        return True
    if value in {"false", "False", "FALSE"}:
        return False
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        inner = value[1:-1]
        return inner.replace("''", "'") if value[0] == "'" else inner
    try:
        return int(value)
    except ValueError:
        pass
    try:
        return float(value)
    except ValueError:
        return value


# --------------------------------------------------------------------------
# Graph derivation
# --------------------------------------------------------------------------

def _is_iri(value: Any) -> bool:
    return isinstance(value, str) and bool(IRI_RE.match(value))


def _iri_values(value: Any) -> list[str]:
    if _is_iri(value):
        return [value]
    if isinstance(value, list):
        return [item for item in value if _is_iri(item)]
    return []


def _edge_type_for_key(key: str) -> str | None:
    lowered = key.lower()
    for suffix, edge_type in FIELD_EDGE_TYPES:
        if lowered == suffix or lowered.endswith("-" + suffix):
            return edge_type
    return None


def _is_imports_key(key: str) -> bool:
    lowered = key.lower()
    return lowered == IMPORTS_SUFFIX or lowered.endswith("-" + IMPORTS_SUFFIX)


def _local_name(iri: str) -> str:
    return iri.rstrip("/").rsplit("/", 1)[-1].rsplit("#", 1)[-1]


def _ontology_iri(value: str) -> str:
    # Import lists commonly carry a trailing slash that the defining
    # source resource omits; normalize so both name one Ontology node.
    return value.rstrip("/")


def _scalar_list(value: Any) -> list[Any] | None:
    if isinstance(value, list) and all(not isinstance(v, (dict, list)) for v in value):
        return list(value)
    return None


def build_graph(root: Path, parser: str = "auto") -> GraphData:
    records, bundle_meta, skipped, parser_used = load_bundle(root, parser)

    # resource IRI -> concept id (first in sorted order wins; duplicates counted)
    resource_to_id: dict[str, str] = {}
    duplicate_resources = 0
    for record in records:
        resource = record.metadata.get("resource")
        if _is_iri(resource):
            if resource in resource_to_id:
                duplicate_resources += 1
            else:
                resource_to_id[resource] = record.concept_id
    concept_ids = {record.concept_id for record in records}

    externals: dict[str, dict[str, Any]] = {}
    ontologies: dict[str, dict[str, Any]] = {}
    edges: dict[tuple, dict[str, Any]] = {}
    broken_body_links = 0

    def ontology(iri: str, title: str | None = None) -> str:
        iri = _ontology_iri(iri)
        node = ontologies.setdefault(iri, {
            "iri": iri, "name": _local_name(iri), "title": None, "has_concepts": False,
        })
        if title and not node["title"]:
            node["title"] = title
        return iri

    def add_edge(edge_type: str, from_label: str, from_value: str,
                 to_label: str, to_value: str, via: str,
                 props: dict[str, Any] | None = None) -> None:
        key = (edge_type, from_label, from_value, to_label, to_value, via)
        if key not in edges:
            edges[key] = {
                "type": edge_type, "from_label": from_label, "from": from_value,
                "to_label": to_label, "to": to_value, "via": via,
                "props": props or {},
            }

    def add_iri_edge(edge_type: str, from_id: str, iri: str, via: str) -> None:
        target_id = resource_to_id.get(iri)
        if target_id is not None:
            add_edge(edge_type, "Concept", from_id, "Concept", target_id, via)
        else:
            externals.setdefault(iri, {"iri": iri, "name": _local_name(iri)})
            add_edge(edge_type, "Concept", from_id, "External", iri, via)

    concepts: list[dict[str, Any]] = []
    for record in records:
        meta = record.metadata
        generated = meta.get("generated") if isinstance(meta.get("generated"), dict) else {}
        verified_raw = meta.get("verified") or []
        if isinstance(verified_raw, dict):
            verified_raw = [verified_raw]
        verified = [e for e in verified_raw if isinstance(e, dict) and e.get("by")] \
            if isinstance(verified_raw, list) else []
        sources_raw = meta.get("sources") or []
        if isinstance(sources_raw, dict):
            sources_raw = [sources_raw]
        sources = [s for s in sources_raw if isinstance(s, dict) and s.get("resource")] \
            if isinstance(sources_raw, list) else []

        props: dict[str, Any] = {
            "id": record.concept_id,
            "path": record.path,
            "title": _optional_str(meta.get("title")),
            "type": _optional_str(meta.get("type")),
            "resource": _optional_str(meta.get("resource")),
            "description": _optional_str(meta.get("description")),
            "status": record.status,
            "stale_after": _optional_str(meta.get("stale_after")),
            "trust_tier": record.trust_tier,
            "tags": _scalar_list(meta.get("tags")) or [],
            "verified_by": [str(e["by"]) for e in verified],
            "verified_at": [str(e["at"]) for e in verified if e.get("at")],
            "generated_by": _optional_str(generated.get("by")),
            "generated_at": _optional_str(generated.get("at")),
            "source_ids": [str(s["id"]) for s in sources if s.get("id")],
            "source_resources": [str(s["resource"]) for s in sources],
        }
        # Preserve scalar / scalar-list extension fields as properties
        # (x-fibo-restrictions text, x-fibo-gate reasons, ...). IRI-valued
        # fields become edges below instead of duplicated property lists.
        for key in sorted(meta):
            if key in HANDLED_KEYS or _edge_type_for_key(key) or _is_imports_key(key):
                continue
            value = meta[key]
            if _iri_values(value) and (isinstance(value, str) or len(_iri_values(value)) == len(value)):
                continue  # generic REFERENCES edge below
            scalar_list = _scalar_list(value)
            if scalar_list is not None:
                props[_prop_name(key)] = scalar_list
            elif not isinstance(value, (dict, list)):
                props[_prop_name(key)] = value
        concepts.append(props)

        # Defining source(s) -> Ontology, and imports hang off the ontology
        # (a concept records its home ontology's owl:imports; the graph
        # states them once per ontology, not once per concept).
        home_ontologies: list[str] = []
        for source in sources:
            iri = ontology(str(source["resource"]), _optional_str(source.get("title")))
            ontologies[iri]["has_concepts"] = True
            home_ontologies.append(iri)
            edge_props = {}
            if source.get("id"):
                edge_props["source_id"] = str(source["id"])
            if source.get("title"):
                edge_props["source_title"] = str(source["title"])
            add_edge("DEFINED_IN", "Concept", record.concept_id,
                     "Ontology", iri, "sources", edge_props)

        for key in sorted(meta):
            if key in HANDLED_KEYS:
                continue
            values = _iri_values(meta[key])
            if not values:
                continue
            if _is_imports_key(key):
                for iri in values:
                    target = ontology(iri)
                    if home_ontologies:
                        for home in home_ontologies:
                            if home != target:
                                add_edge("IMPORTS", "Ontology", home,
                                         "Ontology", target, key)
                    else:
                        add_edge("IMPORTS", "Concept", record.concept_id,
                                 "Ontology", target, key)
                continue
            edge_type = _edge_type_for_key(key) or "REFERENCES"
            for iri in values:
                if not (edge_type == "REFERENCES" and iri == meta.get("resource")):
                    add_iri_edge(edge_type, record.concept_id, iri, key)

        if record.superseded_by_id and record.superseded_by_id in concept_ids \
                and record.superseded_by_id != record.concept_id:
            add_edge("SUPERSEDED_BY", "Concept", record.concept_id,
                     "Concept", record.superseded_by_id, "superseded_by")

    # Body links last: a REFERENCES edge is added only when no typed edge
    # already connects the pair, so e.g. a "Subclass of:" body link does
    # not duplicate the SUBCLASS_OF edge from frontmatter.
    connected = {(e["from"], e["to_label"], e["to"]) for e in edges.values()
                 if e["from_label"] == "Concept"}
    for record in records:
        for target, is_external, resolved in record.links:
            if is_external:
                if not _is_iri(target):
                    continue
                target_id = resource_to_id.get(target)
                if target_id is not None:
                    pair = (record.concept_id, "Concept", target_id)
                    if target_id != record.concept_id and pair not in connected:
                        add_edge("REFERENCES", "Concept", record.concept_id,
                                 "Concept", target_id, "body-link")
                        connected.add(pair)
                else:
                    pair = (record.concept_id, "External", target)
                    if pair not in connected:
                        externals.setdefault(target, {"iri": target, "name": _local_name(target)})
                        add_edge("REFERENCES", "Concept", record.concept_id,
                                 "External", target, "body-link")
                        connected.add(pair)
            else:
                if not resolved or not resolved.endswith(".md"):
                    continue
                target_id = resolved[:-3]
                if target_id == record.concept_id:
                    continue
                if target_id not in concept_ids:
                    broken_body_links += 1
                    continue
                pair = (record.concept_id, "Concept", target_id)
                if pair not in connected:
                    add_edge("REFERENCES", "Concept", record.concept_id,
                             "Concept", target_id, "body-link")
                    connected.add(pair)

    edge_list = sorted(edges.values(), key=lambda e: (
        e["type"], e["from_label"], e["from"], e["to_label"], e["to"], e["via"]))
    external_list = [externals[iri] for iri in sorted(externals)]
    ontology_list = [ontologies[iri] for iri in sorted(ontologies)]

    edge_counts: dict[str, int] = {}
    for edge in edge_list:
        edge_counts[edge["type"]] = edge_counts.get(edge["type"], 0) + 1
    trust_counts: dict[str, int] = {}
    status_counts: dict[str, int] = {}
    for props in concepts:
        trust_counts[props["trust_tier"]] = trust_counts.get(props["trust_tier"], 0) + 1
        status_counts[props["status"]] = status_counts.get(props["status"], 0) + 1

    bundle = {
        "id": "bundle",
        "title": _optional_str(bundle_meta.get("title")),
        "okf_version": _optional_str(bundle_meta.get("okf_version")),
        "description": _optional_str(bundle_meta.get("description")),
        "license": _optional_str(bundle_meta.get("license")),
        "stale_after": _optional_str(bundle_meta.get("stale_after")),
        "concept_count": len(concepts),
        "external_count": len(external_list),
        "ontology_count": len(ontology_list),
    }
    summary = {
        "parser": parser_used,
        "concepts": len(concepts),
        "externals": len(external_list),
        "ontologies": len(ontology_list),
        "edges": len(edge_list),
        "edges_by_type": dict(sorted(edge_counts.items())),
        "trust_tiers": dict(sorted(trust_counts.items())),
        "statuses": dict(sorted(status_counts.items())),
        "skipped_non_concepts": skipped,
        "duplicate_resources": duplicate_resources,
        "broken_body_links": broken_body_links,
    }
    return GraphData(bundle, concepts, external_list, ontology_list, edge_list, summary)


def _optional_str(value: Any) -> str | None:
    if value is None or value == "" or value == []:
        return None
    return str(value)


def _prop_name(key: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", key)


# --------------------------------------------------------------------------
# Cypher rendering (deterministic: everything sorted, no timestamps)
# --------------------------------------------------------------------------

def _cypher_value(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ", ".join(_cypher_value(item) for item in value) + "]"
    if isinstance(value, dict):
        items = ", ".join(
            f"{key}: {_cypher_value(value[key])}" for key in sorted(value))
        return "{" + items + "}"
    return json.dumps(str(value), ensure_ascii=False)


def _chunks(rows: list, size: int):
    for start in range(0, len(rows), size):
        yield rows[start:start + size]


def render_cypher(graph: GraphData, chunk_size: int = 500, prune: bool = False) -> str:
    summary = graph.summary
    lines = [
        "// OKF bundle -> Neo4j derived query index (generated by export_neo4j.py).",
        "// The bundle is the source of truth; this graph is disposable and",
        "// re-derivable. Loading is idempotent (MERGE)"
        + ("; --prune makes it an exact mirror." if prune else "."),
        f"// concepts={summary['concepts']} externals={summary['externals']} "
        f"ontologies={summary['ontologies']} edges={summary['edges']}",
        "// edges by type: " + ", ".join(
            f"{name}={count}" for name, count in summary["edges_by_type"].items()),
        "",
        "CREATE CONSTRAINT concept_id IF NOT EXISTS FOR (n:Concept) REQUIRE n.id IS UNIQUE;",
        "CREATE INDEX concept_resource IF NOT EXISTS FOR (n:Concept) ON (n.resource);",
        "CREATE CONSTRAINT external_iri IF NOT EXISTS FOR (n:External) REQUIRE n.iri IS UNIQUE;",
        "CREATE CONSTRAINT ontology_iri IF NOT EXISTS FOR (n:Ontology) REQUIRE n.iri IS UNIQUE;",
        "CREATE CONSTRAINT bundle_id IF NOT EXISTS FOR (n:Bundle) REQUIRE n.id IS UNIQUE;",
        "",
        f"MERGE (b:Bundle {{id: 'bundle'}}) SET b += {_cypher_value(graph.bundle)};",
        "",
    ]
    for label, key, rows in [
        ("Concept", "id", graph.concepts),
        ("External", "iri", graph.externals),
        ("Ontology", "iri", graph.ontologies),
    ]:
        for chunk in _chunks(rows, chunk_size):
            lines.append(f"UNWIND {_cypher_value(chunk)} AS r")
            lines.append(f"MERGE (n:{label} {{{key}: r.{key}}}) SET n += r;")
        lines.append("")

    if prune:
        # Exact mirror: drop managed relationships before re-creating them
        # (covers changed/removed edges), stale nodes after (below).
        types = "|".join(MANAGED_EDGE_TYPES)
        lines += [
            f"MATCH (a)-[r:{types}]->(b)",
            "WHERE (a:Concept OR a:Ontology) AND (b:Concept OR b:External OR b:Ontology)",
            "DELETE r;",
            "",
        ]

    # Group edges so each statement MATCHes endpoints by label + key.
    groups: dict[tuple, list[dict[str, Any]]] = {}
    for edge in graph.edges:
        groups.setdefault(
            (edge["type"], edge["from_label"], edge["to_label"]), []).append(edge)
    key_of = {"Concept": "id", "External": "iri", "Ontology": "iri"}
    for (edge_type, from_label, to_label) in sorted(groups):
        rows = [{
            "from": e["from"], "to": e["to"], "via": e["via"], "props": e["props"],
        } for e in groups[(edge_type, from_label, to_label)]]
        from_key, to_key = key_of[from_label], key_of[to_label]
        for chunk in _chunks(rows, chunk_size):
            lines.append(f"UNWIND {_cypher_value(chunk)} AS r")
            lines.append(
                f"MATCH (a:{from_label} {{{from_key}: r.from}}) "
                f"MATCH (b:{to_label} {{{to_key}: r.to}}) "
                f"MERGE (a)-[e:{edge_type} {{via: r.via}}]->(b) SET e += r.props;")
        lines.append("")

    if prune:
        for label, key, rows in [
            ("Concept", "id", graph.concepts),
            ("External", "iri", graph.externals),
            ("Ontology", "iri", graph.ontologies),
        ]:
            keep = [row[key] for row in rows]
            lines.append(
                f"MATCH (n:{label}) WHERE NOT n.{key} IN {_cypher_value(keep)} "
                "DETACH DELETE n;")
        lines.append("")
    return "\n".join(lines)


# --------------------------------------------------------------------------
# Direct load via Neo4j HTTP Query API (stdlib only, parameterized)
# --------------------------------------------------------------------------

CONSTRAINT_STATEMENTS = [
    "CREATE CONSTRAINT concept_id IF NOT EXISTS FOR (n:Concept) REQUIRE n.id IS UNIQUE",
    "CREATE INDEX concept_resource IF NOT EXISTS FOR (n:Concept) ON (n.resource)",
    "CREATE CONSTRAINT external_iri IF NOT EXISTS FOR (n:External) REQUIRE n.iri IS UNIQUE",
    "CREATE CONSTRAINT ontology_iri IF NOT EXISTS FOR (n:Ontology) REQUIRE n.iri IS UNIQUE",
    "CREATE CONSTRAINT bundle_id IF NOT EXISTS FOR (n:Bundle) REQUIRE n.id IS UNIQUE",
]


def load_statements(graph: GraphData, chunk_size: int = 1000,
                    prune: bool = False) -> list[tuple[str, dict[str, Any]]]:
    """Parameterized equivalent of render_cypher(), for --load-url."""
    statements: list[tuple[str, dict[str, Any]]] = [
        (statement, {}) for statement in CONSTRAINT_STATEMENTS]
    statements.append((
        "MERGE (b:Bundle {id: 'bundle'}) SET b += $props",
        {"props": graph.bundle}))
    for label, key, rows in [
        ("Concept", "id", graph.concepts),
        ("External", "iri", graph.externals),
        ("Ontology", "iri", graph.ontologies),
    ]:
        for chunk in _chunks(rows, chunk_size):
            statements.append((
                f"UNWIND $rows AS r MERGE (n:{label} {{{key}: r.{key}}}) SET n += r",
                {"rows": chunk}))
    if prune:
        types = "|".join(MANAGED_EDGE_TYPES)
        statements.append((
            f"MATCH (a)-[r:{types}]->(b) "
            "WHERE (a:Concept OR a:Ontology) "
            "AND (b:Concept OR b:External OR b:Ontology) DELETE r", {}))
    groups: dict[tuple, list[dict[str, Any]]] = {}
    for edge in graph.edges:
        groups.setdefault(
            (edge["type"], edge["from_label"], edge["to_label"]), []).append(edge)
    key_of = {"Concept": "id", "External": "iri", "Ontology": "iri"}
    for (edge_type, from_label, to_label) in sorted(groups):
        rows = [{
            "from": e["from"], "to": e["to"], "via": e["via"], "props": e["props"],
        } for e in groups[(edge_type, from_label, to_label)]]
        from_key, to_key = key_of[from_label], key_of[to_label]
        for chunk in _chunks(rows, chunk_size):
            statements.append((
                f"UNWIND $rows AS r "
                f"MATCH (a:{from_label} {{{from_key}: r.from}}) "
                f"MATCH (b:{to_label} {{{to_key}: r.to}}) "
                f"MERGE (a)-[e:{edge_type} {{via: r.via}}]->(b) SET e += r.props",
                {"rows": chunk}))
    if prune:
        for label, key, rows in [
            ("Concept", "id", graph.concepts),
            ("External", "iri", graph.externals),
            ("Ontology", "iri", graph.ontologies),
        ]:
            statements.append((
                f"MATCH (n:{label}) WHERE NOT n.{key} IN $keep DETACH DELETE n",
                {"keep": [row[key] for row in rows]}))
    return statements


def load_via_http(graph: GraphData, base_url: str, user: str, password: str,
                  database: str = "neo4j", chunk_size: int = 1000,
                  prune: bool = False) -> int:
    """POST each statement to the HTTP Query API; return statement count.

    Uses /db/<database>/query/v2 (Neo4j 2025+ / recent 5.x); falls back
    to the transactional /db/<database>/tx/commit endpoint on HTTP 404.
    """
    base = base_url.rstrip("/")
    auth = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    use_tx_endpoint = False
    statements = load_statements(graph, chunk_size=chunk_size, prune=prune)
    for statement, parameters in statements:
        while True:
            if use_tx_endpoint:
                url = f"{base}/db/{database}/tx/commit"
                payload = {"statements": [
                    {"statement": statement, "parameters": parameters}]}
            else:
                url = f"{base}/db/{database}/query/v2"
                payload = {"statement": statement, "parameters": parameters}
            request = urllib.request.Request(
                url, data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json",
                         "Authorization": auth})
            try:
                with urllib.request.urlopen(request, timeout=300) as response:
                    body = json.loads(response.read() or b"{}")
            except urllib.error.HTTPError as error:
                detail = error.read().decode("utf-8", "replace")[:500]
                if error.code == 404 and not use_tx_endpoint:
                    use_tx_endpoint = True
                    continue
                raise RuntimeError(
                    f"Neo4j HTTP {error.code} for statement "
                    f"{statement[:80]!r}: {detail}") from error
            errors = body.get("errors") or []
            if errors:
                raise RuntimeError(f"Neo4j error for statement "
                                   f"{statement[:80]!r}: {errors}")
            break
    return len(statements)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Export an OKF bundle to an idempotent Neo4j Cypher script.")
    parser.add_argument("bundle", type=Path, help="bundle directory (contains index.md)")
    parser.add_argument("-o", "--out", type=Path, default=None,
                        help="output .cypher file (default: stdout unless --load-url)")
    parser.add_argument("--load-url", default=None, metavar="URL",
                        help="load directly via Neo4j HTTP Query API, e.g. "
                             "http://localhost:7474 (parameterized, fast); "
                             "password from --password-env")
    parser.add_argument("--user", default="neo4j", help="Neo4j user (default neo4j)")
    parser.add_argument("--password-env", default="NEO4J_PASSWORD",
                        help="env var holding the Neo4j password "
                             "(default NEO4J_PASSWORD)")
    parser.add_argument("--database", default="neo4j",
                        help="Neo4j database name (default neo4j)")
    parser.add_argument("--prune", action="store_true",
                        help="exact mirror: delete stale managed nodes/edges on load")
    parser.add_argument("--chunk-size", type=int, default=None,
                        help="rows per UNWIND statement (default 500; "
                             "1000 when loading via --load-url)")
    parser.add_argument("--parser", choices=["auto", "runtime", "fallback"],
                        default="auto",
                        help="frontmatter parser (default: okf_runtime if importable)")
    args = parser.parse_args(argv)

    if not args.bundle.is_dir():
        parser.error(f"bundle directory does not exist: {args.bundle}")
    graph = build_graph(args.bundle, parser=args.parser)
    if args.load_url:
        password = os.environ.get(args.password_env)
        if password is None:
            parser.error(f"--load-url needs the Neo4j password in "
                         f"${args.password_env} (see --password-env)")
        count = load_via_http(
            graph, args.load_url, args.user, password,
            database=args.database,
            chunk_size=max(1, args.chunk_size or 1000),
            prune=args.prune)
        print(f"loaded via {args.load_url} ({count} statements)", file=sys.stderr)
    if args.out:
        args.out.write_text(
            render_cypher(graph, chunk_size=max(1, args.chunk_size or 500),
                          prune=args.prune),
            encoding="utf-8")
    elif not args.load_url:
        sys.stdout.write(render_cypher(
            graph, chunk_size=max(1, args.chunk_size or 500), prune=args.prune))
    summary = graph.summary
    print(
        f"concepts={summary['concepts']} externals={summary['externals']} "
        f"ontologies={summary['ontologies']} edges={summary['edges']} "
        f"parser={summary['parser']}",
        file=sys.stderr)
    print("edges by type: " + ", ".join(
        f"{name}={count}" for name, count in summary["edges_by_type"].items()),
        file=sys.stderr)
    print("trust tiers: " + ", ".join(
        f"{name}={count}" for name, count in summary["trust_tiers"].items()),
        file=sys.stderr)
    if summary["skipped_non_concepts"] or summary["duplicate_resources"] \
            or summary["broken_body_links"]:
        print(
            f"warnings: skipped_non_concepts={summary['skipped_non_concepts']} "
            f"duplicate_resources={summary['duplicate_resources']} "
            f"broken_body_links={summary['broken_body_links']}",
            file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
