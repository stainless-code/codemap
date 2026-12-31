---
anchor: global
category: Coverage & churn
measure:
  column: untested_churn_score
  things: files with Git history, functions and measured coverage
  path: file_path
identity:
  - file_path
params:
  - name: row_limit
    type: number
    required: false
    default: 20
    no_limit: -1
    description: Maximum rows to return (default 20; -1 for all)
  - name: path_prefix
    type: string
    required: false
    default: ""
    no_limit: ""
    description: Only files whose path starts with this, for example a folder such as src/lib/ (a literal prefix, not a LIKE pattern)
actions:
  - type: review-untested-churn
    auto_fixable: false
    description: "This file changes, branches and is only partly tested: `untested_churn_score` = `weighted_commits` × `max_complexity` × the share of statements that no measured test ran."
---

Files that change often, are complex and have little coverage, highest score first; top 20 by default. For planning tests.

```bash
codemap ingest-coverage coverage/coverage-final.json
codemap query --recipe files-by-untested-churn
codemap query --recipe files-by-untested-churn --params path_prefix=src/lib/
```

`untested_churn_score` = `weighted_commits` × `max_complexity` × (1 − `coverage_pct` / 100). So a fully tested file scores 0. `weighted_commits` and `max_complexity` are those of `churn-complexity`, `coverage_pct` is that of `files-by-coverage`.

**Not measured is not 0 %.** A file that the loaded report doesn't contain isn't ranked. A message says how many such files change and have functions, and names the first ones. Without loaded coverage, or without Git history, the list is empty and a message says so.

Test files are left out.

`--position` adds where `untested_churn_score` stands among all files in the ranking. `codemap skill recipes` defines the columns.
