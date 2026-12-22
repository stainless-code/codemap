---
"@stainless-code/codemap": patch
---

`stale-imports` and `add-jsdoc-deprecated` now suggest edits that fit the source line as it is written: quotes, spacing, aliases, `import type`, import attributes, several unused names, `async` functions, generators, CRLF and byte order marks. `codemap apply` accepts them, and an edit never touches other code on the line. Lines that can't be edited safely get no row: multi-line imports, several statements on one line, namespace imports and comments. A file that changed or is missing is left out of a query and is a conflict in `apply`. The rows name the finding (`source` and `unused_names`, or `file_path` and `name`), so gates and baselines no longer count a moved line as a new finding, and ids from a gate work in `codemap verify` and `apply --rows`. Baselines of these two recipes that 0.11 saved must be saved again.
