---
anchor: global
category: Graphs & types
params:
  - name: without_barrels
    type: boolean
    required: false
    default: false
    description: When true, leave out files that only re-export.
  - name: row_limit
    type: number
    required: false
    default: 15
    description: Maximum rows to return (default 15; -1 for all)
actions:
  - type: inspect-fan-in
    description: "Files by importer count, highest first; `coverage_pct` is the file's measured statement coverage, or null when no coverage was measured for the file."
---

Files ordered by importer count, highest first, up to `row_limit` (default 15); `coverage_pct` is measured coverage or null.

The `dependencies` table aggregates static imports, `export … from` barrel re-exports, and resolved dynamic `import()` edges, so `fan_in` counts every indexed file that imports the row's file.

- **`coverage_pct`** is the share of covered statements in the file's measured functions. It is `null` without coverage for the file; load it with `codemap ingest-coverage`.
- **`without_barrels=true`** leaves out files that only re-export.

```bash
codemap query --recipe fan-in --params without_barrels=true
codemap query --recipe fan-in --params row_limit=50
```

Provenance is on `dependencies.kind` (`static` / `dynamic`). A static edge wins when a file both imports and dynamically imports the same target. Scope the ranking to sync-only consumers with `WHERE kind = 'static'`.
