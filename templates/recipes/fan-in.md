---
anchor: global
category: Graphs & types
measure:
  column: fan_in
  things: imported files
  path: to_path
params:
  - name: without_barrels
    type: boolean
    required: false
    default: false
    no_limit: false
    description: When true, leave out files that only re-export.
  - name: row_limit
    type: number
    required: false
    default: 15
    no_limit: -1
    description: Maximum rows to return (default 15; -1 for all)
actions:
  - type: review-fan-in
    description: "`fan_in` files import this file. The recipe `importers-of-file` lists them; `coverage_pct` is its measured coverage, null when not measured."
---

Files by how many files import them, highest first, with their measured coverage; top 15 by default.

`fan_in` counts static imports, `export … from` re-exports, and dynamic `import()` with a known target. A change to such a file can reach all its importers.

- **`coverage_pct`** is the share of covered statements in the file's measured functions. It is `null` without coverage for the file: run `codemap ingest-coverage` first.
- **`without_barrels=true`** leaves out files that only re-export, which often lead the list.

```bash
codemap query --recipe fan-in --params without_barrels=true
```

Provenance is on `dependencies.kind` (`static` / `dynamic`). A static edge wins when a file both imports and dynamically imports the same target. Scope the ranking to sync-only consumers with `WHERE kind = 'static'`.

`--position` adds where `fan_in` stands among all files that are imported at least once in the project, tests apart from other code; `--base <ref>` adds what it was before your change. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe fan-in --position --base main
```
