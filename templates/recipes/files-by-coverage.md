---
anchor: global
category: Coverage & churn
params:
  - name: row_limit
    type: number
    required: false
    default: 100
    description: Maximum rows to return (default 100; -1 for all)
actions:
  - type: inspect-file-coverage
    auto_fixable: false
    description: "Files by measured statement coverage, lowest first; `coverage_pct` is null for a file whose measured statements total 0."
---

Files ordered by measured statement coverage, lowest first, up to `row_limit` (default 100).

Aggregates the `coverage` table (one row per function, plus `<module>` for the code outside functions) by `file_path` (no separate `file_coverage` rollup table in v1; the `GROUP BY` reads the table's primary key).

`coverage_pct` is `NULL` when a file has zero testable statements (empty modules, type-only files, interface declarations) — sorted last so they don't drown out actual zero-coverage files.

Empty until you run `codemap ingest-coverage <path>`; without loaded coverage the answer carries a warning and lists nothing.
