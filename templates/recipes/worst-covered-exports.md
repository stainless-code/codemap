---
anchor: global
category: Coverage & churn risk
actions:
  - type: add-test-suite
    auto_fixable: false
    description: "Exported function with low or no coverage. If callers exist (use the `calls` table to check), refactor risk goes up with every change."
---

Exported functions ranked by lowest coverage when choosing public functions to test.

`COALESCE(c.coverage_pct, 0) = 0` treats "no coverage row" and "0% coverage" identically. To distinguish them (e.g. if you want to know which uncovered symbols have _some_ callers), join `calls` on `callee_name = s.name`.

Functions without a body, such as `declare function`, are left out: there is nothing to cover.

Pair with [`untested-and-dead`](./untested-and-dead.md) to split the result set: low-coverage symbols _with_ callers are refactor-risk; low-coverage symbols _without_ callers are dead-code candidates.

Empty until you run `codemap ingest-coverage <path>`.
