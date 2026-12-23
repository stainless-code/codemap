---
"@stainless-code/codemap": minor
---

Imports now follow `customConditions` from `tsconfig.json`. If a package of your monorepo names its source for such a condition (`"exports": { ".": { "my-source": "./src/index.ts", "default": "./dist/index.js" } }`), imports of it lead to that source instead of a build or nowhere. `affected`, `impact`, `rename` and unused exports use these imports. The setting comes from the tsconfig that includes the importing file, also through `extends` and `references`.

A file that is added to or deleted from a package linked in `node_modules` now updates the imports of that package without a full rebuild.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
