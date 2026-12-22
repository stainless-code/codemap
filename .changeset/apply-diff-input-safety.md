---
"@stainless-code/codemap": patch
---

`codemap apply --diff-input` and MCP/HTTP `apply_diff_input` now apply unified diffs exactly when every hunk is an existing-line replacement with equal removed and added lines and matching context, and otherwise refuse before writing with the file, hunk and a `git apply` hint; insertions, deletions, newline changes, new/deleted/renamed files, mode changes, binary diffs and non-diff text no longer succeed silently. `apply --rows` and `apply_rows` refuse malformed rows instead of dropping them. Apply, `rename` and `--diff-input` refuse non-UTF-8 files and leave the whole batch untouched, while UTF-8 files with a byte order mark keep it.
