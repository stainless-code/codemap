---
"@stainless-code/codemap": patch
---

`add-jsdoc-deprecated` and `stale-imports` emit indexed edit positions hydrated from indexed source files at output time; ad-hoc SQL and recipe overrides without the same internal columns are unchanged, and changed or missing files are omitted from query rows while apply reports them as conflicts. `stale-imports` emits one row per import line, removes every unused name in one edit, and deletes a line only when an all-unused statement is alone on the line; multi-line imports, multiple statements on one line, namespace/side-effect companions, and commented or non-whitespace lines get no row. `add-jsdoc-deprecated` covers generator declarations, keeps UTF-8 BOMs and CRLF endings, and skips lines with preceding statements; arrow/`const` functions get no row. Gates and baselines compare raw rows on both sides. An older 0.12 index rebuilds once to capture import spans and specifier columns.
