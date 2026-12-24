---
"@stainless-code/codemap": patch
---

- With `autoIndex: false` and no index yet, `query`, `show`, `impact`, `validate` and the other lookups now say that there is no index and name `codemap --full`. Before, they printed `no such table` and left an empty `index.db` behind.
- When codemap can't write to its folder, for example in a read-only project, it says so and names `--state-dir`, instead of a bare `EACCES`.
- The same goes for `query --no-auto-index` without an index, also for SQL that reads no table, such as `SELECT 1`.
- A file that is written all the time no longer makes every lookup in a running server take about a second. After ten seconds of constant changes, lookups stop waiting for that file.
- `codemap affected` and `--changed-since` no longer write to `.git/index`. `git status` used to store new file times there.
