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
    description: When true, also list functions of Python that something else may call (`used` = `possibly`) or of which codemap can't know it (`unknown`)
actions:
  - type: review-uses
    auto_fixable: false
    description: "No call or read of this exported function was found. `coverage_pct` 0 means that the measured tests never ran it, null that coverage was not measured for it. `is_entry_file` = 1: something loads the file without an import; `entry_rule` says whether a built-in rule or the `entryFiles` setting knows that."
---

Exported functions with no caller or read in the index and no measured coverage above 0%, such as when looking for dead code.

Combines two evidence axes:

1. **Structural**: The exported function has no matching AST call or bound value or JSX read. Calls match by resolved symbol ID or by callee spelling; a call of a library's function or a test framework's global (`calls.callee_resolution_kind = 'library'`) doesn't count by its spelling. Functions without a body, such as `declare function`, are left out.
2. **Runtime**: measured coverage of 0%, or none measured. A function that the tests ran is left out.

Functions that code can take from a whole module are left out too, also through a barrel: after `import * as api`, `import("./api")` or `require("./api")`, what the code takes by name, and every function of the module when it hands on the object (`use(api)`, `{ ...api }`, `api[key]`). A message says how many functions without a known call are left out for that last reason alone, and names the places.

| `coverage_pct` | Meaning                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `0`            | Coverage was measured, and the function never ran                                |
| `null`         | Not measured: no coverage is loaded, or the report has no entry for the function |

Entry files come last. Before them, functions with a measured 0% come first, then those without a measurement. Without any coverage a message says how to load it (`codemap ingest-coverage <coverage-final.json|lcov.info>`, Istanbul or LCOV from any test runner).

If the list is cut at `row_limit`, a message names the total. Another message says that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install (type-only imports aside): code that only these imports use can then be listed too. It also says so when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

An alias counts when a code file of the project has the path behind it, so a missing generated file, an image or a module that a framework makes up gives no message. When a `tsconfig.json` needs a file that doesn't exist yet, such as `.svelte-kit/tsconfig.json` or `.nuxt/tsconfig.app.json`, the message names it.

Exports that a file sets with `module.exports` or `exports.name` are not known. If the project has such files, a message names them. A gate on this recipe fails when they outnumber the files with ES exports.

```bash
codemap query --recipe exported-functions-without-callers
codemap query --recipe exported-functions-without-callers --params path_prefix=apps/web/,row_limit=200
codemap query --recipe exported-functions-without-callers --params file_path=src/utils.ts
```

## How sure a row is

`used`, `why` and `seen_at` say whether something may use the function after all, with the words that [`unimported-exports`](unimported-exports.md) explains. For Python, only rows with `used` = `no` are listed, unless you pass `include_uncertain=1`: a decorator such as `@app.route` may keep a function, or a config names it. The answer says how many were left out, and why.

## Entry files

`is_entry_file` is 1 for a file that something loads without an import. `entry_rule` says how Codemap knows that: `built-in` for the places below, `setting` for a pattern of `entryFiles` in the Codemap config. When both apply, it says `built-in`.

- `page`, `layout` and `route` files below an `app/` folder, and SvelteKit's `+page`, `+layout`, `+server` and `+error` files.
- In a Next.js app, next to a `next.config.*` or in a package that imports `next`: everything in `pages/` and `src/pages/`, and the other special files in `app/` and `src/app/`, such as `loading` or `sitemap`; also `middleware`, `proxy`, `instrumentation` and `mdx-components` in its folder or in `src/`.
- In a package that declares `@sveltejs/kit`: `src/hooks`, `src/hooks.server`, `src/hooks.client`, `src/params` and everything in `src/params/`.
- Next to an `astro.config.*`: `src/pages/`. Next to a `react-router.config.*` or `remix.config.*`: `app/routes/`.
- In `server/` next to a `nuxt.config.*` or `nitro.config.*`, or in a package that declares `nitro` or `nitropack`: `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/`, `modules/` and `utils/`.
- `*.stories.*` files, of which Storybook reads every export.
- Everything in a folder `__mocks__`, which Jest and Vitest load in place of the module.
- `*.config.*` in the project root or next to a `package.json`, `content.config.*` in the `src/` of an Astro app, and in any folder the configs of `eslint`, `oxlint`, `prettier`, `stylelint` and `lint-staged`.
- Files that a tool finds by the name: names that start with a dot, everything in `.storybook/`, `gulpfile.*`, `Gruntfile.*`, `vitest.workspace.*`, `*.bench.*`, `*.check.*` in a folder `__checks__`, and `_meta.*` in a package that declares `nextra`.

## Evidence of use

The recipe excludes import tokens by their exact positions and counts other bound reads on the same line.

## Known limits

- In `.vue`, `.svelte`, `.astro` and `.mdx` files Codemap reads the imports and nothing else, so an import there counts as a use. A name that only a template uses, such as a component that a plugin or Nuxt imports by itself, is not known: its function is listed here.
- A call hides every exported function with the called name, in any file, unless it is known to call a library.
- Value reads include functions passed as arguments and stored for later use. A read gives evidence of use without proving runtime invocation. Export specifiers and bare default-export identifiers do not count as reads for this recipe.
- Computed member calls, qualified JSX tags, and the public API of a published package can escape the available evidence.
