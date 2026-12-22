---
"@stainless-code/codemap": patch
---

Indexing now skips symbolic links and paths through them in incremental runs, `--files`, the watcher, and scoped runs, matching full rebuilds, and removes old rows when an indexed file becomes such a link. `snippet` no longer reads source through a link that points outside the project.

`codemap --files` on a project without an index marks the index partial, so whole-project reads rebuild or refuse with the `codemap --full` hint instead of answering from the subset; on an existing full index it stays full. Concurrent `audit --base` runs wait for the index lock instead of failing, and `query --print-plan` writes nothing to the state directory.
