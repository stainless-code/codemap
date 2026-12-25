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
  - type: review-file-coverage
    auto_fixable: false
    description: "`coverage_pct` is the share of the file's statements that the measured tests ran: `hit_statements` of `total_statements`."
---

Files by measured statement coverage, lowest first; 100 by default.

Aggregates the `coverage` table (one row per function, plus `<module>` for the code outside functions) by `file_path` (no separate `file_coverage` rollup table in v1; the `GROUP BY` reads the table's primary key).

A file that the report doesn't contain, or that has no statements (only types, for example), is not listed.

Without loaded coverage the list is empty and a message says so. Load it with `codemap ingest-coverage <path>`.
