---
anchor: global
category: Coverage & churn risk
actions:
  - type: prioritise-test-targets
    auto_fixable: false
    description: "Files ranked by ascending statement coverage. Lowest-coverage files first — natural backlog for test-writing effort."
---

Files ranked by statement coverage when choosing where to add tests.

Aggregates the symbol-level `coverage` table by `file_path` (no separate `file_coverage` rollup table in v1; the `GROUP BY` reads the table's primary key).

`coverage_pct` is `NULL` when a file has zero testable statements (empty modules, type-only files, interface declarations) — sorted last so they don't drown out actual zero-coverage files.

Empty until you run `codemap ingest-coverage <path>`.
