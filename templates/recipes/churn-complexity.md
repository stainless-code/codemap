---
anchor: global
category: Coverage & churn
measure:
  column: churn_complexity_score
  things: files
  path: file_path
  name: symbol_name
identity:
  - file_path
  - parent_name
  - symbol_name
actions:
  - type: review-churn-complexity
    auto_fixable: false
    description: "A file (or function, with `by_symbol=true`) that changes and branches: `churn_complexity_score` = `weighted_commits` × complexity. Read it with `codemap snippet`; `fan-in` says how many files import it."
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum rows to return (default 20; -1 for all)
  - name: min_complexity
    type: number
    required: false
    default: 1
    no_limit: 0
    description: Minimum cyclomatic complexity (default 1)
  - name: by_symbol
    type: boolean
    required: false
    default: false
    changes_value: true
    things: functions
    description: When true, one row per symbol; default false ranks files (max complexity in-file)
  - name: path_prefix
    type: string
    required: false
    default: ""
    no_limit: ""
    description: Limit to files under this path prefix (e.g. src/lib/)
---

Files or functions by Git churn times cyclomatic complexity, highest first; top 20 by default.

Not the alias `codemap most-imported`, which counts importers (`fan-in`). Without Git history or ingested churn the list is empty and a message says so.

Default: git refresh every index (`churn.halfLifeDays`, `churn.since` / `--churn-since`). When config `churn.file` is set, that JSON loads on every index and **skips** git log (including in git repos). Manual twin: `codemap ingest-churn <file.json>` for non-git repos and CI fixtures.

```bash
codemap query --recipe churn-complexity
codemap query --recipe churn-complexity --params min_complexity=10,row_limit=10
codemap query --recipe churn-complexity --params by_symbol=true
codemap query --recipe churn-complexity --params path_prefix=src/lib/
codemap ingest-churn churn-metrics.json
```

`weighted_commits` counts the commits that changed the file. A commit counts less the older it is, in whole days (UTC) before the day of the newest commit (HEAD): half after `churn.halfLifeDays` (default 90). So the same commit gives the same number whenever you run it.

`lines_added` and `lines_removed` are the lines that these commits added to and removed from the file, all together. Codemap counts them only with `"churn": { "lines": true }` in the config, or after `codemap --with-churn-lines`, because a full index takes longer with it. Otherwise they are null (not measured), and a message says so. They are also null for a file that Git treats as binary in any of these commits, and when a loaded churn file has none. The ranking doesn't need them.

`churn_complexity_score` = `weighted_commits × complexity`. `churn_complexity_score_normalized` is 0–100 against the highest score among the matching rows, computed before `row_limit` cuts the list.

**Output columns:** shared — `file_path`, `weighted_commits`, `commit_count`, `lines_added`, `lines_removed`, `churn_trend`, `churn_complexity_score`, `churn_complexity_score_normalized`. File grain (`by_symbol=false`, default) — `symbol_name`/`symbol_kind`/`parent_name`/`line_start` null; `max_complexity`, `avg_complexity`. Symbol grain (`by_symbol=true`) — `symbol_name`, `symbol_kind`, `parent_name` (the class or function around it), `line_start`; `max_complexity` = symbol complexity. `churn_trend` is `accelerating`, `stable`, or `cooling`: it compares the weight of the commits from the last 45 days before HEAD (half of `churn.halfLifeDays`) with that of the older ones. It is null below 4 commits.

**Ingest JSON** (`ingest-churn` / `ingest_churn` / `churn.file`): array of `{file_path, commit_count, weighted_commits, lines_added?, lines_removed?, last_commit_at?, churn_trend?, computed_at?}`. Manual ingest keeps rows for paths the index does not currently list (they apply once indexed); config `churn.file` applies to indexed paths only.

`--position` adds where `churn_complexity_score` stands among all files, or with `by_symbol=true` all functions, that have Git history and a function in the project, tests apart from other code. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe churn-complexity --position
```
