---
"@stainless-code/codemap": patch
---

`add-jsdoc-deprecated` and `stale-imports` now emit exact source-line edit rows from indexed positions, with `before_pattern` / `after_pattern` filled from the file on disk at the shared query/apply boundary. This covers quotes, spacing, `import type`, default + named imports, and `async` or non-exported function declarations without storing source lines in the index; changed or missing files drop the row (apply reports the content conflict). Lines that cannot be edited safely — multi-line imports, multiple unused names mixed with kept names, namespace/side-effect companions, and arrow/`const` functions — get no row, as listed in each recipe's docs. An older 0.12 index rebuilds once to capture import spans and specifier columns.
