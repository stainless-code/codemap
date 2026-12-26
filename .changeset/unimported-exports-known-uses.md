---
"@stainless-code/codemap": minor
---

**`unimported-exports` says more about each row**, so that you can ask for the rows that matter:

- The new column `exported_by` says that a file which a `package.json` names exports the name, also through a barrel: `public package`, or `private package` when that `package.json` has `"private": true` or no `name`. Rows of public packages are now listed after the rows that are used in their own file, before entry files.
- `is_entry_file` is 1 for `*.stories.*` files, also in `exported-functions-without-callers`.
- `export * as Radio from "./radio"` counts like a namespace import of `./radio` when something imports `Radio`. Names in `./radio` are no longer listed then.
- `--params include_known_uses=false` leaves out rows that are used in their own file, exported by a public package or in entry files. By default all rows stay in the list.
- `--params count_test_imports=false` treats imports from test files as no use, to find what only tests use.

For your own SQL: `package_entries` has the new column `is_private`. In `re_export_chains`, `export * as X from "./f"` now ends at the whole module, with `to_name` = `*`; before, `to_name` was `X`.
