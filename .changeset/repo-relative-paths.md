---
"@stainless-code/codemap": patch
---

Paths handed to codemap as they come from Git — repository-relative, as `git diff --name-only` prints them — are now understood when the project is a folder inside its repository, such as a package of a monorepo. This covers `affected` (arguments, `--stdin`, and the MCP/HTTP `paths` list, also for deleted and renamed files), `query --changed-since`, gates with `scope: "changed"` (a new folder that is not in git yet counts as changed), `validate`, `--files`, `file` (also with an absolute path), `show`/`snippet`/`impact`/`node --in`, path parameters of recipes, and `apply --diff-input`, which refuses a path that could mean two different files instead of guessing. Paths of sibling packages are ignored; `--files` with only paths outside the project indexes nothing, says so in one sentence, and still exits 0. Commands run from a Git hook give the same answers as outside it.

Coverage reports are matched the same way: a report whose paths are relative to the repository now lands in a package project, files that are not in the index are counted as `unmatched_files`, and when nothing in a report belongs to the project the result says so instead of reporting success. `ingest-coverage` without an index now says to run `codemap` once first.

`--group-by owner` now also reads CODEOWNERS at the root of the repository when the project folder has none, matching patterns against repository-relative paths like GitHub: `/apps/github` and `**/logs` include everything below the folder, `docs/*` and `docs/api/` count from the root, `?` stands for one character, and a pattern without owners takes the owner away. The project's own file still wins, and the error when there is none lists every place that was looked at.
