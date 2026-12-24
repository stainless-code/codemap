---
anchor: global
category: Coverage & churn
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    description: Maximum rows to return (default 20; -1 for all)
actions:
  - type: inspect-export-coverage
    auto_fixable: false
    description: "Exported function by measured coverage: `coverage_pct` is the ingested value, or null when the coverage report has no row for the function."
---

Exported functions ordered by measured coverage, lowest first, up to `row_limit` (default 20).

Only files that the coverage report contains are listed. Test files are left out: files with `describe` / `it` / `test` calls, `*.test.*`, `*.spec.*` and `__tests__/` folders. In a listed file, a function without its own coverage row has `coverage_pct` null — not measured for that function, so it sorts after the measured values rather than as 0%.

Functions without a body, such as `declare function`, are left out: there is nothing to cover.

Empty until you run `codemap ingest-coverage <path>`; without loaded coverage the answer carries a warning and lists nothing. An empty answer without coverage says nothing about your tests.
