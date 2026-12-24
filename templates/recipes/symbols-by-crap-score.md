---
anchor: global
category: Coverage & churn
params:
  - name: min_crap
    type: number
    required: false
    default: 30
    description: Minimum CRAP score (default 30)
  - name: min_complexity
    type: number
    required: false
    default: 1
    description: Minimum cyclomatic complexity (default 1)
  - name: max_coverage
    type: number
    required: false
    default: 100
    description: Maximum measured coverage in percent (default 100)
  - name: row_limit
    type: number
    required: false
    default: 50
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: inspect-crap-score
    auto_fixable: false
    description: "Symbols by CRAP score over measured coverage: `coverage_pct` is the ingested value, and `crap_score` is null — so no row is listed — when coverage was not measured for the symbol."
---

Symbols ranked by CRAP score — cyclomatic complexity combined with measured coverage — highest score first, up to `row_limit` (default 50).

Ranks symbols by **CRAP score** — `CC² × (1 - coverage_pct/100)³ + CC` where `CC = symbols.complexity` and `coverage_pct` is the symbol's ingested coverage. Only rows with `crap_score >= min_crap` (default 30), `complexity >= min_complexity` (default 1) and measured `coverage_pct <= max_coverage` (default 100) are listed.

A symbol without a coverage row has no measured coverage, so its `crap_score` is null and it is not listed at any `min_crap` — not measured is never shown as 0%. The answer carries a warning when no coverage data is loaded at all. Load coverage with `codemap ingest-coverage <coverage-final.json|lcov.info>` (Istanbul or LCOV from any test runner); the score then uses those measured values, including a measured 0%.

```bash
codemap query --recipe symbols-by-crap-score --json
codemap query --recipe symbols-by-crap-score --params min_crap=15 --json
codemap query --recipe symbols-by-crap-score --params min_crap=0,min_complexity=10,max_coverage=50 --json
```

Columns: `name`, `kind`, `file_path`, `line_start`, `line_end`, `complexity`, `coverage_pct`, `crap_score`.
