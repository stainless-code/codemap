---
"@stainless-code/codemap": patch
---

Resolve imports when the project root contains a symlink. Support TypeScript source files imported with `.js`, `.mjs`, or `.cjs` extensions, including package self-references through `exports`.

Package exports pointing to unindexed build output do not create source dependency edges. Codemap does not infer a build-to-source mapping.
