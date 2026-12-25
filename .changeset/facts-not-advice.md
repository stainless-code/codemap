---
"@stainless-code/codemap": minor
---

Answers state facts: names say what is measured, and a value that was not measured is `null` instead of `0`. Asking for a renamed recipe fails and names the new one; there are no aliases.

**Renamed recipes**

| Before                      | Now                                  |
| --------------------------- | ------------------------------------ |
| `untested-and-dead`         | `exported-functions-without-callers` |
| `worst-covered-exports`     | `exports-by-coverage`                |
| `high-crap-score`           | `symbols-by-crap-score`              |
| `high-cognitive-complexity` | `functions-by-cognitive-complexity`  |
| `churn-complexity-hotspots` | `churn-complexity`                   |
| `clone-hotspots`            | `files-by-duplicated-tokens`         |
| `find-leftover-console`     | `find-console-calls`                 |
| `stale-imports`             | `unused-imports`                     |

Use the new names in gates, in `codemap-ignore` comments (a message names the first file with an old one), in project recipes that replace a bundled one, and save baselines of these recipes again. `codemap gate --base` reads an old name at the merge base as the new one, so the pull request that upgrades can pass.

**Renamed and removed columns**

| Recipe                               | Before                                      | Now                                                               |
| ------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------- |
| `churn-complexity`                   | `hotspot_score`, `hotspot_score_normalized` | `churn_complexity_score`, `churn_complexity_score_normalized`     |
| `symbols-by-crap-score`              | `effective_coverage_pct`, `coverage_source` | `coverage_pct`, always measured                                   |
| `exported-functions-without-callers` | `confidence`                                | read `coverage_pct` (0 or `null`) and `is_entry_file`             |
| `find-decorator-usage`               | `target_symbol_id`                          | removed: a row number of the index that changed with every update |

**Renamed commands:** `codemap dead-code` is `codemap no-callers`, `codemap hotspots` is `codemap most-imported`, `codemap coverage-gaps` is `codemap least-covered`. An old name fails and names the new one.

**Not measured is `null`**

- `exported-functions-without-callers` and `exports-by-coverage`: `coverage_pct` is `null` for a function without measured coverage, and 0 only when the tests never ran it.
- `symbols-by-crap-score` no longer estimates coverage from imports. Functions without measured coverage have no score and are not listed. Without any coverage the list is empty, a message says so, and a gate on it fails.
- `call-path`: `line_start` is `null` for a step between two files, which was 0.
- Recipes that show coverage say so when none is loaded, also `fan-in`.

**Limits are parameters:** `fan-in`, `fan-out`, `files-by-coverage`, `files-largest`, `functions-by-cognitive-complexity`, `symbols-by-crap-score`, `large-functions`, `visibility-tags` and `exports-by-coverage` take `row_limit` (-1 for all). The defaults are the old limits.

**Recipe actions** say what a row is and how to look closer, not what to do about it. These types have new names: `review-churn-hotspot` → `review-churn-complexity`, `flag-caller` → `review-deprecated-uses`, `review-stability` → `review-fan-in`, `review-coupling` → `review-fan-out`, `prioritise-test-targets` → `review-file-coverage`, `split-file` → `review-file-size`, `review-for-deletion` → `review-uses`, `review-test-coverage` → `review-test-files`, `flag-non-public` → `review-visibility`, `add-test-suite` → `review-export-coverage`, `remove-stale-import` → `remove-unused-import`.

The catalog groups `CI / dead code / boundaries`, `Coverage & churn risk` and `Smells & quality` are now `Usage & boundaries`, `Coverage & churn` and `Code shape`.

**Same commit, same answer:** `churn-complexity` counts the age of a commit in whole days before HEAD instead of before the run, so its numbers change once and then stay the same for a commit. The new index format makes the next run rebuild the index. Rows also come in the same order after an update and after a rebuild.

`codemap file` averages coverage over measured functions only, and `codemap context --for` classifies questions about churn as `churn` instead of `refactor-priority`.
