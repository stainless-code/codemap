---
"@stainless-code/codemap": patch
---

`audit --base` and gates run with `--base` now work when the project is a folder inside its git repository, such as a package of a monorepo. Before, they stopped with "--base requires a git repository". Paths in the report stay relative to the project folder, a base commit from before the folder existed counts as an empty project, and a tsconfig that extends a file above the project folder — the usual monorepo setup — resolves at the base from the base commit's copy of that file, so alias imports no longer look newly introduced.
