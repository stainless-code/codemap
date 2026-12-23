---
"@stainless-code/codemap": minor
---

Imports that only a hand-written declaration file answers now lead to it: `import type { X } from "./rules"` with `rules.d.ts`, also as `.d.mts`, `.d.cts`, `./rules.js`, a folder with `index.d.ts`, or through `paths` in `tsconfig.json`. `affected`, `impact`, `rename` and unused exports follow these imports. With another file next to it, such as `rules.ts` or `rules.js`, the import leads to that one, as before.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
