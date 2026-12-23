---
anchor: global
category: Coverage & churn risk
actions:
  - type: add-test-suite
    auto_fixable: false
    description: "Exported function with low or no coverage. If callers exist (use the `calls` table to check), refactor risk goes up with every change."
---

Exported functions ranked by lowest coverage when choosing public functions to test.

Only files that the coverage report contains are listed. Test files are left out: files with `describe` / `it` / `test` calls, `*.test.*`, `*.spec.*` and `__tests__/` folders. In a listed file, a function without its own coverage row counts as 0%.

Functions without a body, such as `declare function`, are left out: there is nothing to cover.

Pair with [`untested-and-dead`](./untested-and-dead.md) to split the result set: low-coverage symbols _with_ callers are refactor-risk; low-coverage symbols _without_ callers are dead-code candidates.

Empty until you run `codemap ingest-coverage <path>`. An empty answer without coverage says nothing about your tests.
