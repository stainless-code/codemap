---
anchor: global
category: Coverage & churn risk
actions:
  - type: review-churn-hotspot
    auto_fixable: false
    description: "High git churn × cyclomatic complexity — read source with snippet; check fan-in before refactor. Not the codemap hotspots alias (import fan-in)."
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    description: Maximum rows to return (default 20)
  - name: min_complexity
    type: number
    required: false
    default: 1
    description: Minimum cyclomatic complexity (default 1)
  - name: by_symbol
    type: boolean
    required: false
    default: false
    description: When true, one row per symbol; default false ranks files (max complexity in-file)
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Limit to files under this path prefix (e.g. src/lib/)
---

Files or symbols ranked by churn times complexity when prioritizing frequently changed code for refactoring.

Files or symbols ranked by **git churn × cyclomatic complexity**. Distinct from the outcome alias `codemap hotspots` (import **fan-in** via `fan-in` recipe).

Default: git refresh every index (`churn.halfLifeDays`, `churn.since` / `--churn-since`). When config `churn.file` is set, that JSON loads on every index and **skips** git log (including in git repos). Manual twin: `codemap ingest-churn <file.json>` for non-git repos and CI fixtures.

```bash
codemap query --recipe churn-complexity-hotspots
codemap query --recipe churn-complexity-hotspots --params min_complexity=10,row_limit=10
codemap query --recipe churn-complexity-hotspots --params by_symbol=true
codemap query --recipe churn-complexity-hotspots --params path_prefix=src/lib/
printf '[{"file_path":"src/lib/cache.ts","commit_count":9,"weighted_commits":4.2,"lines_added":95,"lines_removed":40,"last_commit_at":"2026-05-15T09:00:00Z","churn_trend":"stable","computed_at":"2026-05-15T09:00:00Z"}]\n' > churn-metrics.json
codemap ingest-churn churn-metrics.json
```

`hotspot_score` = `weighted_commits × complexity`. `hotspot_score_normalized` is 0–100 vs the corpus max in the result set.

**Output columns:** shared — `file_path`, `weighted_commits`, `commit_count`, `churn_trend`, `hotspot_score`, `hotspot_score_normalized`. File grain (`by_symbol=false`, default) — `symbol_name`/`symbol_kind`/`line_start` null; `max_complexity`, `avg_complexity`. Symbol grain (`by_symbol=true`) — `symbol_name`, `symbol_kind`, `line_start`; `max_complexity` = symbol complexity. `churn_trend` is `accelerating`, `stable`, or `cooling` when enough history exists.

**Ingest JSON** (`ingest-churn` / `ingest_churn` / `churn.file`): array of `{file_path, commit_count, weighted_commits, lines_added?, lines_removed?, last_commit_at?, churn_trend?, computed_at?}`. Manual ingest keeps rows for paths the index does not currently list (they apply once indexed); config `churn.file` applies to indexed paths only.

Triage with `snippet` before large refactors.
