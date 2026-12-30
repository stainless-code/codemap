---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - package
  - finding
params:
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional prefix of the package.json path, for example a folder such as apps/web/ (default ""; a literal prefix, not a LIKE pattern)
  - name: finding
    type: string
    required: false
    default: ""
    description: Only `not imported` or only `not declared` (default both)
  - name: include_known_uses
    type: boolean
    required: false
    default: true
    description: When false, leave out declared packages that a script or config file names, that another declared package requires as a peer, or that a file imports where they are not declared.
  - name: row_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: review-packages
    auto_fixable: false
    description: "`evidence` says what was found and `found_at` where. `not imported` with `no mention found`: no import, script or config file in the project names the package. Something can still need it: a plugin that its tool finds by itself, or a command that code starts. `possible mention`: look at `found_at`, the word can belong to another command. `; peers not checked`: another package can need it as a peer. `not declared`: no package.json above the file declares the package."
---

Packages that a `package.json` declares and no file imports, and packages that are imported and not declared, with what was found.

```bash
codemap query --recipe package-mismatches
codemap query --recipe package-mismatches --params include_known_uses=false,path_prefix=apps/web/
codemap query --recipe package-mismatches --params "finding=not declared"
```

## What counts

An import, a script or a config file counts for the nearest `package.json` above it that declares the package. When none above it does, it counts for every one that declares the package.

- `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies` are read. `declared_as` names them.
- Imports, `export … from`, `require` and literal `import()` count, also of a sub-path. An import of `x` counts for `@types/x` too.
- The project's own packages, `workspace:` versions and Node built-ins are left out. `bun` counts as built in when a `package.json` above the import declares `@types/bun` or `bun-types`.
- A catalog (`pnpm-workspace.yaml`, `.yarnrc.yml`, `catalog` in a `package.json`) declares packages. It is no use.

`evidence` for `not imported`:

- **`no mention found`**: nothing in the project imports the package, and no script or config file names it or one of its commands.
- **`used only below another package.json that declares it`**: no use counts for this `package.json`, but another part of the project declares and uses the package, at `found_at`.
- **`not installed, so its commands are not known`**: no import was found and nothing below this `package.json` names it, but a script can run a command with another name, as `tsc` of `typescript`.
- **`imported where it is not declared`**: a file imports it, and no `package.json` above that file declares it.
- **`named in a script or config file`**: `found_at` is the first place. In a script the word has to stand where a command stands, as `tsc` in `cd app && npx tsc`.
- **`possible mention`**: a script has the word, but not as a command of this package. `typedoc --plugin typedoc-plugin-markdown` uses the package `typedoc-plugin-markdown`, `apk add curl` doesn't use the package `add`. `found_at` is the place to look at.
- **`required peer of x`**: the same `package.json` declares `x`, and `x` needs this package beside itself. Optional peers don't count. When `x` itself has no use, both can go. Of several, the first by name is shown.

`; peers not checked` at the end: some package of this `package.json` is not installed, and no lockfile says which peers it needs. So this row can be a required peer of it. Codemap reads the installed packages, then `pnpm-lock.yaml`, `package-lock.json`, `npm-shrinkwrap.json`, `bun.lock` or `yarn.lock` (from Yarn 2).

`import_files` counts the files in the whole project that import the package.

`evidence` for `not declared`: whether the import leads to `node_modules`, or that only `@types/x` is declared. `file_path` is the nearest `package.json`, `found_at` the first import below it, `import_files` the number of files below it that import the package. Files without a `package.json` above them are left out. An alias that only a bundler or a framework makes, such as `@theme/Layout` or `@site/src/x` in Docusaurus, looks like a package and appears as `the import does not resolve`. A message names the aliases from `paths` of a tsconfig that lead to a file that isn't there, for example before a tool has written it.

## What is not seen

- A command that code starts, for example `spawn("biome")`, and a path into `node_modules` in code outside of config files.
- `import("x").T` in a type, `/// <reference types="x" />`, and `require.resolve("x")` outside of config files.
- A plugin or an optional peer dependency that another package loads without a config that names it.
- Files that aren't indexed. Messages name `.vue`, `.svelte`, `.astro` and `.mdx` files that `include` in the Codemap config leaves out, packages that aren't installed, and a `package.json` that can't be read. The command line prints them to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

Config files are indexed files next to a `package.json`, at the root, below a folder that starts with a dot, or with a name that starts with a dot or contains `config`, and every `Dockerfile`, `Makefile` and `.sh` file. In CSS files only `@plugin` counts. In YAML files below `.github/` and in Compose files, only what stands in `run`, `command` and `entrypoint` counts as a script; other words are possible mentions. Comments that start with `#`, Markdown and lock files don't count.

## As a gate

This one finds a package that a pull request adds and doesn't import, and an import that it adds without a declaration:

```json
{
  "gates": [
    {
      "name": "No unexplained packages",
      "recipe": "package-mismatches",
      "params": { "include_known_uses": false },
      "scope": "introduced",
      "max": 0,
      "level": "error"
    }
  ]
}
```

## Your own SQL

`declared_packages` holds each declared package with its kind, version, commands and `required_peers`. `package_mentions` holds the first line of each script or config file that names a package, with `is_possible` = 1 for a possible mention: only these names, never another word or value of the file. The view `package_imports` holds each import of a package.
