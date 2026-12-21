# Example: OKF bundle → Neo4j derived query index

`export_neo4j.py` derives a Neo4j graph from any OKF bundle: the bundle
stays the source of truth (git, trust metadata, provenance), Neo4j
becomes a disposable Cypher query index. Standard-library Python only,
no plugins (no n10s), idempotent parameterized `MERGE` load
via Neo4j's HTTP Query API (or a generated Cypher file).

```bash
NEO4J_PASSWORD=<password> python3 examples/neo4j/export_neo4j.py \
    path/to/bundle --load-url http://localhost:7474
# or: --out bundle.cypher, then load the file with cypher-shell
```

Full recipe — graph model, field→edge mapping, example queries,
refresh/`--prune`, limitations: [docs/NEO4J.md](../../docs/NEO4J.md).
