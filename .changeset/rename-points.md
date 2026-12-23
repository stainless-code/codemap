---
"@stainless-code/codemap": minor
---

Three fixes for `codemap rename`, also through `apply rename-preview`, MCP and HTTP:

- A class with a decorator on the line above and no `export` can be renamed, and no longer blocks a rename of others with that name. The same for a name on another line than its `class`, `function` or `enum` keyword.
- With `--define-in`, a file with several definitions of the name stops the rename and lists them, instead of renaming them all. Pick one with the new `--define-line <line>` (`define_line`), or with `--kind`.
- Lines with the name in `.vue`, `.svelte` and `.mdx` files are listed in `skipped_uses`. Codemap does not edit these files.

Symbols have a new column, `name_line`: the line of the name, which `name_column_start` counts on. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
