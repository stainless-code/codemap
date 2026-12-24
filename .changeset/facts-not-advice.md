---
"@stainless-code/codemap": minor
---

Recipes, columns and outcome aliases now say what is measured, and a value that was not measured is `null` instead of `0`. Asking for a renamed recipe by its old name fails and names the new one; there are no aliases.

| Renamed from                           | Use now                              |
| -------------------------------------- | ------------------------------------ |
| `untested-and-dead`                    | `exported-functions-without-callers` |
| `worst-covered-exports`                | `exports-by-coverage`                |
| `high-crap-score`                      | `symbols-by-crap-score`              |
| `high-cognitive-complexity`            | `functions-by-cognitive-complexity`  |
| `churn-complexity-hotspots`            | `churn-complexity`                   |
| `clone-hotspots`                       | `files-by-duplicated-tokens`         |
| `find-leftover-console`                | `find-console-calls`                 |
| `stale-imports`                        | `unused-imports`                     |
| `hotspot_score`                        | `churn_complexity_score`             |
| `hotspot_score_normalized`             | `churn_complexity_score_normalized`  |
| `effective_coverage_pct` (CRAP recipe) | `coverage_pct` (measured only)       |
| CLI verb `dead-code`                   | `exported-functions-without-callers` |
| CLI verb `hotspots`                    | `most-imported`                      |
| CLI verb `coverage-gaps`               | `exports-by-coverage`                |

- `exported-functions-without-callers` no longer returns `coverage_pct` 0 when no coverage was loaded: the column is `null` (measured 0 stays 0), rows order by coverage evidence, and the `confidence` column is gone — `coverage_pct` and `is_entry_file` carry the same facts.
- `exports-by-coverage` likewise returns `null` for a function with no coverage row in a covered file, ordered after the measured values.
- `symbols-by-crap-score` drops the graph-estimated coverage tiers (85/40/0) and the `coverage_source` column. CRAP is `CC² × (1 − coverage_pct/100)³ + CC` over ingested coverage only; without a coverage row a symbol is not listed, and the answer warns that no coverage is loaded.
- The per-file rollup average (`avg_coverage_pct` on `codemap file`) averages only rows with a measured percentage.
- Recipe `actions` types were renamed from `review-…`/`flag-…` advice labels to `inspect-…` names, and their texts now say what a row is instead of what to do about it.
- `fan-in`, `fan-out`, `files-by-coverage`, `files-largest`, `functions-by-cognitive-complexity`, `symbols-by-crap-score`, `large-functions`, `visibility-tags` and `exports-by-coverage` gained a `row_limit` parameter (default = the limit that was hard-coded in their SQL; `-1` returns all rows). Their descriptions name the limit.
- Catalog categories `CI / dead code / boundaries`, `Coverage & churn risk` and `Smells & quality` are now `CI & boundaries`, `Coverage & churn` and `Duplication, size & code shape`.
- Saved baselines, gates and suppressions that name a renamed recipe stop matching; rename them to the new ids above.
