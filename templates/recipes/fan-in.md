---
anchor: global
category: Graphs & types
params:
  - name: without_barrels
    type: boolean
    required: false
    default: false
    description: When true, leave out files that only re-export.
actions:
  - type: review-stability
    description: "High fan-in: changes here ripple through many consumers. Protect with tests before refactoring."
---

Files ranked by dependent count when assessing how widely a change could propagate or what is risky to refactor.

Files at the top are the most depended-on in the codebase (the `dependencies` table aggregates static imports, `export … from` barrel re-exports, and resolved dynamic `import()` edges) — changes here ripple through many consumers. Protect with tests before refactoring; treat as the project's de-facto stable API even if not formally exported.

- **`coverage_pct`** is the share of covered statements in the file's measured functions. It is `null` without coverage for the file: run `codemap ingest-coverage` first. Many importers and low coverage make a risky refactor.
- **`without_barrels=true`** leaves out files that only re-export, which often lead the list.

```bash
codemap query --recipe fan-in --params without_barrels=true
```

Provenance is on `dependencies.kind` (`static` / `dynamic`). A static edge wins when a file both imports and dynamically imports the same target. Scope the ranking to sync-only consumers with `WHERE kind = 'static'`.
