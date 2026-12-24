---
"@stainless-code/codemap": patch
---

`audit --base` now resolves imports through `node_modules` at the base commit the same way it does at head. Before, a tsconfig that extends a package, or an import of a workspace or installed package, looked newly introduced at the base because the snapshot contained no `node_modules` — even on a clean work tree. Workspace packages resolve to the base commit's copies, installed packages to the copies in your working tree, and existing audit caches are rebuilt once.
