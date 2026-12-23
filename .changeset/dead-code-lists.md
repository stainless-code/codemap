---
"@stainless-code/codemap": patch
---

The recipes `unimported-exports` and `untested-and-dead` no longer list code that is loaded with `import()`, for example `const { save } = await import("./save")`, `import("./save").then(…)` or `lazy(() => import("./Page"))`. As with `import * as`, such an import counts for everything that the file exports, except types.

- `unimported-exports` has a column `used_in_file`. With 1, the file itself uses the name, so only the keyword `export` is extra.
- Both have a column `is_entry_file`. It is 1 for pages, layouts and routes that a framework finds by their place: Next.js, SvelteKit, Astro, Nuxt server routes, Remix and React Router. These rows come last.
- When imports of your own packages can't be followed to their source, for example before an install, a message says that the list is unsafe and names the most frequent imports.
- `path_prefix` limits the list to a folder, and `row_limit` sets its length (-1 for all). When the list is cut, a message names the total.
- `untested-and-dead` has a column `confidence`: `high` when coverage data says 0 %, `medium` without coverage data, `low` in an entry file.
- `coverage-confirmed-dead` is gone. Use `untested-and-dead`, which answers the same question. Its columns `reason` and `caller_count` went with it: `confidence` says the same as `reason`, and `caller_count` was always 0. Ignore comments that name `coverage-confirmed-dead` have to name `untested-and-dead` now.

The command line prints the messages to stderr. MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`.
