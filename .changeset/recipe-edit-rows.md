---
"@stainless-code/codemap": patch
---

`add-jsdoc-deprecated` and `stale-imports` rows now carry the exact source line, so `codemap apply --dry-run` accepts them across quotes, spacing, `import type`, default + named imports, and `async` or non-exported function declarations. Lines that cannot be edited safely — multi-line imports, multiple unused names mixed with kept names, namespace/side-effect companions, and arrow/`const` functions — get no row, as listed in each recipe's docs. An older 0.12 index rebuilds once to capture the source lines.
