---
anchor: global
category: Coverage & churn risk
params:
  - name: min_crap
    type: number
    required: false
    default: 30
    description: Minimum CRAP score threshold (industry default 30)
  - name: min_complexity
    type: number
    required: false
    default: 1
    description: Minimum cyclomatic complexity (default 1)
  - name: max_coverage
    type: number
    required: false
    default: 100
    description: Maximum effective coverage in percent, measured or estimated (default 100)
actions:
  - type: review-crap-score
    auto_fixable: false
    description: "High CRAP (complex + undertested) — add tests or simplify before refactor. Check coverage_source: measured rows used ingested coverage; estimated rows use graph tiers only."
---

Symbols ranked by complexity and effective coverage risk when choosing refactoring targets.

Ranks symbols by **CRAP score** — `CC² × (1 - effective_coverage/100)³ + CC` where `CC = symbols.complexity`.

**Coverage precedence:** ingested `coverage` rows win (`coverage_source: measured`) — including **0% measured**, which overrides graph tiers even when tests reference the symbol. Otherwise graph-estimated tiers (`coverage_source: estimated`) via value-only `dependencies` fan-out (type-only imports are excluded at index time):

| Tier    | When                                                                                          |
| ------- | --------------------------------------------------------------------------------------------- |
| **85%** | Symbol directly referenced from a test file (`bindings`-resolved `references` or AST `calls`) |
| **40%** | Symbol's `file_path` is dependency-reachable from any test file, within 50 imports            |
| **0%**  | Otherwise                                                                                     |

Without ingested coverage the score is an estimate that only gives an order: use it to decide what to look at first, not to say how well a symbol is tested. Run `codemap ingest-coverage` before CI gates.

```bash
codemap query --recipe high-crap-score --json
codemap query --recipe high-crap-score --params min_crap=15 --json
codemap query --recipe high-crap-score --params min_crap=0,min_complexity=10,max_coverage=50 --json
```

The last one lists complex, barely tested symbols whatever their score.
