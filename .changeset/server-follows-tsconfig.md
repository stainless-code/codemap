---
"@stainless-code/codemap": minor
---

The lookups of a running server (MCP and HTTP) and `codemap watch` now follow every file that decides where an import leads. They missed a changed path alias when `include` left out `tsconfig.json`, or when the `tsconfig.json` extends a file above the project, as in most monorepos: `impact` went on naming the old importers until another command updated the index. The same goes for `package.json`, `pnpm-workspace.yaml` and a base tsconfig with another name or in an excluded folder.

The first run after the upgrade rebuilds the index.
