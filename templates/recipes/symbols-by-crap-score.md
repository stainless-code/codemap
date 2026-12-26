---
anchor: global
category: Coverage & churn
measure:
  column: crap_score
  things: functions with measured coverage
  path: file_path
  name: name
identity:
  - file_path
  - parent_name
  - name
params:
  - name: min_crap
    type: number
    required: false
    default: 30
    no_limit: 0
    description: Minimum CRAP score (default 30)
  - name: min_complexity
    type: number
    required: false
    default: 1
    no_limit: 0
    description: Minimum cyclomatic complexity (default 1)
  - name: max_coverage
    type: number
    required: false
    default: 100
    no_limit: 100
    description: Maximum measured coverage in percent (default 100)
  - name: row_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: review-crap-score
    auto_fixable: false
    description: "`crap_score` = complexity² × (1 − coverage)³ + complexity, from the measured `coverage_pct`. Symbols without measured coverage have no score and are not listed."
---

Functions by CRAP score (complexity combined with measured coverage), highest first; from 30 up, top 50 by default. Needs coverage.

The score is `CC² × (1 − coverage_pct/100)³ + CC`, where `CC` is the cyclomatic complexity (`complexity`). A complex function has a low score only when the tests run most of it.

A function without measured coverage has no score and is not listed; `exports-by-coverage` lists exported ones with `coverage_pct` null. Without any coverage the list is empty, a message says so, and a gate on this recipe fails. Load it with `codemap ingest-coverage <coverage-final.json|lcov.info>` (Istanbul or LCOV from any test runner).

```bash
codemap query --recipe symbols-by-crap-score
codemap query --recipe symbols-by-crap-score --params min_crap=15
codemap query --recipe symbols-by-crap-score --params min_crap=0,min_complexity=10,max_coverage=50
```

The last one lists complex functions whose tests run at most half of them, whatever their score.

`--position` adds where `crap_score` stands among all functions with measured coverage in the project, tests apart from other code. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe symbols-by-crap-score --position
```
