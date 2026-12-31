---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - name
params:
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix, for example a folder such as apps/web/ (default ""; a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 100
    no_limit: -1
    description: Maximum rows to return (default 100; -1 for all)
  - name: file_path
    type: string
    required: false
    default: ""
    description: Only the functions of this file (default "" for all files)
  - name: include_uncertain
    type: boolean
    required: false
    default: false
    description: When true, also list functions that something else may call (`used` = `possibly`) or of which codemap can't know it (`unknown`)
actions:
  - type: review-uses
    auto_fixable: false
    description: "No call or read of this exported function was found, and `why` says what was. With `used` = `possibly` or `unknown`, look at `seen_at` before you remove it. `coverage_pct` 0 means that the measured tests never ran it, null that coverage was not measured for it."
---

Exported functions that nothing in the project calls or reads, and that no test runs as far as coverage says.

Combines two evidence axes:

1. **Structural**: No call leads to the function, and no code reads it as a value or in JSX. A call of another function with the same name is no use of this one. Functions without a body, such as `declare function`, are left out.
2. **Runtime**: measured coverage of 0%, or none measured. A function that the tests ran is left out.

Functions that code can take from a whole module are left out too, also through a barrel: after `import * as api`, `import("./api")` or `require("./api")`, what the code takes by name.

| `coverage_pct` | Meaning                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `0`            | Coverage was measured, and the function never ran                                |
| `null`         | Not measured: no coverage is loaded, or the report has no entry for the function |

Functions with a measured 0% come first, then those without a measurement. Without any coverage a message says how to load it (`codemap ingest-coverage <coverage-final.json|lcov.info>`, Istanbul or LCOV from any test runner).

If the list is cut at `row_limit`, a message names the total. Another message says that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install (type-only imports aside): code that only these imports use can then be listed too. It also says so when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

An alias counts when a code file of the project has the path behind it, so a missing generated file, an image or a module that a framework makes up gives no message. When a `tsconfig.json` needs a file that doesn't exist yet, such as `.svelte-kit/tsconfig.json` or `.nuxt/tsconfig.app.json`, the message names it.

Exports that a file sets with `module.exports` or `exports.name` are not known. If the project has such files, a message names them. A gate on this recipe fails when they outnumber the files with ES exports.

```bash
codemap query --recipe exported-functions-without-callers
codemap query --recipe exported-functions-without-callers --params path_prefix=apps/web/,row_limit=200
codemap query --recipe exported-functions-without-callers --params file_path=src/utils.ts
```

## How sure a row is

`used`, `why` and `seen_at` say whether something may use the function after all, with the words that [`unimported-exports`](unimported-exports.md) explains. Only rows with `used` = `no` are listed, unless you pass `include_uncertain=1`.

**`imported_not_called`** is `no`, too: nobody calls the function, but the file at `seen_at` still imports it or passes it on. Take that away with the function, or the file breaks.

The first line says how many were left out, and why. The most common reasons:

- **`called_from_outside`:** a package without `"private": true`, or an [entry file](unimported-exports.md#entry-files), offers it to somebody outside of the code. In Python the reason is `in_public_package`, and there [other signs](unimported-exports.md#is-it-a-public-package) decide. Functions with a `_` in front are in this list too: they are only for their own file, and it doesn't call them.
- **`file_not_imported`:** nobody imports its file. [`unreached-files`](unreached-files.md) says whether anything leads to the file.
- **`handed_on`:** the code hands on the whole module, as in `use(api)`, `{ ...api }` or `api[key]`.
- **`called_on_unknown_object`:** a call of this name leads nowhere.

## Evidence of use

The recipe excludes import tokens by their exact positions and counts other bound reads on the same line.

## Known limits

- In `.vue`, `.svelte`, `.astro` and `.mdx` files Codemap reads the imports and nothing else, so an import there counts as a use. A name that only a template uses, such as a component that a plugin or Nuxt imports by itself, is not known: its function is listed here.
- Value reads include functions passed as arguments and stored for later use. A read gives evidence of use without proving runtime invocation. Export specifiers and bare default-export identifiers do not count as reads for this recipe.
- Computed member calls and qualified JSX tags can escape the available evidence.
