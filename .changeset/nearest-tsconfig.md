---
"@stainless-code/codemap": patch
---

In a monorepo, imports through an alias such as `@/` now follow the `tsconfig.json` of the app they are in. Before, only the tsconfig in the project's root counted, so `affected`, `impact` and references missed these imports without saying so. A new, changed or deleted tsconfig anywhere in the project refreshes the index, and an alias that leads nowhere counts as unresolved instead of external. To use one tsconfig for all files, set `tsconfigPath`.
