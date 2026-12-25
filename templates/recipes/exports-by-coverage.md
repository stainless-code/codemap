---
anchor: global
category: Coverage & churn
measure:
  column: coverage_pct
  things: exported functions with measured coverage
  path: file_path
  name: name
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum rows to return (default 20; -1 for all)
actions:
  - type: review-export-coverage
    auto_fixable: false
    description: "`coverage_pct` is the share of the function's statements that the measured tests ran, null when the report has no entry for the function. The recipe `find-call-sites` lists its calls."
---

Exported functions of the files in the coverage report by coverage, lowest first, then those without a measurement (null); 20 by default.

Only files that the coverage report contains are listed. Test files are left out: files with `describe` / `it` / `test` calls, `*.test.*`, `*.spec.*` and `__tests__/` folders. A function without an entry in the report has `coverage_pct` null and comes after the measured ones.

Functions without a body, such as `declare function`, are left out: there is nothing to cover.

Without loaded coverage the list is empty and a message says so. Load it with `codemap ingest-coverage <path>`.

`--position` adds where `coverage_pct` stands among all exported functions with measured coverage in the project, tests apart from other code. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe exports-by-coverage --position
```
