---
"@stainless-code/codemap": minor
---

**`package-mismatches` tells a use from a name that only stands somewhere.** In directus, 74 of 199 rows had a wrong or no longer needed reason, most of them the catalog in `pnpm-workspace.yaml`.

- A catalog entry (`pnpm-workspace.yaml`, `.yarnrc.yml`, `catalog` in a `package.json`) declares a package and is no use of it.
- `required peer of x` is new: a package that `x` of the same `package.json` needs. The peers come from the installed packages, else from the lockfile of pnpm, npm, Bun or Yarn (from version 2). Without either, a row ends with `; peers not checked`.
- `possible mention` is new: a script has the word, but not where a command stands, as `add` in `apk add curl`. `include_known_uses=false` keeps these rows, because nobody knows yet. So a gate can find more rows than before.
- `bun` counts as built in when `@types/bun` or `bun-types` is declared.

`declared_packages` has the new column `required_peers`, and `package_mentions` has `is_possible`. The next run builds the index again.
