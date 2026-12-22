---
"@stainless-code/codemap": patch
---

Indexing now skips symbolic links and paths through them in incremental runs, `--files`, the watcher, and scoped runs, matching full rebuilds, and removes old rows when an indexed file becomes such a link. `snippet` no longer reads source through a link that points outside the project.

`codemap --files` normalizes paths (`./a.ts`, `sub/../a.ts`, Windows separators) before comparing or storing them, and on a project without an index marks the index partial, so whole-project reads rebuild or refuse with the `codemap --full` hint instead of answering from the subset; on an existing full index it stays full. Extending a partial index through `--files` or the watcher recounts the include set, tracked folders replaced by links no longer force full rebuilds, and `query --print-plan` reports symlinked anchors as skipped while writing nothing to the state directory. Concurrent `audit --base` runs wait for the index lock instead of failing.
