---
"@stainless-code/codemap": patch
---

In a monorepo, imports of your own packages by name now lead to their source, also when nothing is installed: `@me/lib`, `@me/lib/util`, or a hand-written `@me/lib/Calendar`. Codemap finds the packages through `workspaces` in `package.json` or `pnpm-workspace.yaml` and follows `exports`, `main`, `module` and `types`. `affected`, `impact`, `rename` and unused exports use these imports.

When a package names a file that only a build writes, such as `dist/util.js`, the import leads to the source that `outDir` and `rootDir` in its tsconfig files give, or to the one file with the same name (`src/util.ts`). Without a certain source and without the build, it now counts as unresolved instead of external. The share of resolved imports that an index run prints can therefore go down.

A copy from npm still counts as external: when it is installed, or when a `package.json` asks for a version that your package doesn't have. An index update notices when such a copy is installed or removed.

An update after an edit now also looks at the files in your other packages that import the edited one, so it takes longer when there are many: in cal.com 0.6 instead of 0.4 seconds for a file with 17 importers, in excalidraw 1.3 instead of 0.2 seconds for a file of constants that a large part of the project imports.

`--group-by package` now also understands `**` and `!` in the workspace folders.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
