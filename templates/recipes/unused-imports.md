---
anchor: file
plan_prefix: in_file
category: Usage & boundaries
identity:
  - file_path
  - source
  - unused_names
params:
  - name: in_file
    type: string
    required: false
    description: Only edits in this file, or in the files of this folder.
  - name: include_type_only
    type: boolean
    required: false
    default: false
    description: When true, include unused `import type { … }` specifiers.
  - name: include_uncertain
    type: boolean
    required: false
    default: false
    description: Also list imports in Python that aren't used, but whose file does something when it is loaded.
actions:
  - type: remove-unused-import
    auto_fixable: false
    description: Remove the unused names of an import statement, or all of it when none are used.
    command: codemap apply unused-imports --params in_file={{in_file}},include_type_only={{include_type_only}} --dry-run --force
---

Imported names that their file never uses, as edit rows that remove them.

A name is unused when the file has it only in its import.

```bash
codemap query --recipe unused-imports --format diff-json
codemap query --recipe unused-imports --params in_file=src/bench --format diff-json
codemap apply unused-imports --dry-run
codemap apply unused-imports --params in_file=src/bench --dry-run --force
codemap apply unused-imports --params in_file=src/bench,include_type_only=true --dry-run --force
```

Each row carries `source` (the module specifier), `unused_names` (a JSON array of the local names that the code doesn't use) and `link_only_names` (those among them that a `{@link}` uses) alongside the hydrated line fields. Those three identity columns name the finding: an unused import replaced by a different unused name or module is an introduced and a removed finding, while adding or renaming a used name on the line or moving the line keeps the same identity. Internal offsets and `edit_*` columns are never part of a row key.

**`used`** is `no`, and only in Python it can be `possibly`. Then `why` says:

- **`runs_when_loaded`:** the module does something when it is loaded, such as registering a handler. Python has no import without a name, so the edit can't keep the module and drop the name. `seen_at` is the module. In TypeScript and JavaScript the edit keeps it, see [below](#apply-scope).
- **`passed_on`:** the file may only pass the name on. It is an `__init__.py` without an `__all__`, or it uses less than half of what it imports, with three names or more, or it does nothing but import, or a linter has to leave unused imports in it alone: `per-file-ignores` of Ruff or Flake8 with `F401`. `seen_at` is then the file with that setting.
- **`test_data`:** the file is data that tests read, or a template with `{{…}}` in its path.
- **`syntax_error`:** the file is broken, so codemap knows only a part of it.

These rows are left out unless `include_uncertain` is set, and the answer says how many there are. An import that another file takes from here, or one with `# noqa`, `# pyflakes:ignore` or `# pylint: disable=unused-import`, has no row at all.

## Apply scope

- **Exact line edits** — the recipe emits indexed positions (line, specifier columns); the shared query boundary reads the current source file on disk, but only when the path is in the index, to fill `before_pattern` and `after_pattern`. Quotes, spacing, `import type`, aliases (`foo as bar`), `type Foo` inside braces, `default, { named }` imports, and import attributes (`with { type: "json" }`) match the source as written. In a query, a changed or missing file omits the row; in apply, it reaches the apply engine as the `file content changed since rows were computed` or `file missing` conflict.
- **One row per changed line** — a statement on one line gives one row that removes every unused name (for example `import { used, a, b }` becomes `import { used }`). A statement over several lines gives one row per line that changes, each with the statement's `unused_names`. When every name is unused, its lines are emptied; run your formatter to drop the blank lines.
- **The last import of a file** becomes `export {}` when nothing else makes the file a module. Without it, its names could be there for all files, and its `declare module "x"` would replace the types of `x`.
- **All names unused** — when every specifier on the line is unused and the import statement is alone on its line, `after_pattern` is `""` (or the line's leading U+FEFF when line 1 starts with a BOM) and the line's content is deleted. Mixed default + named imports drop the default and its comma, or the named braces when no named binding remains.
- **The module still runs.** `import { unused } from "./init"` becomes `import "./init"` if the file does something when it is loaded, such as setting a global or a prototype. `why` is then `runs_when_loaded` and `seen_at` the file; all other rows have `no_use_found`. The same goes for a package, unless its `package.json` says `"sideEffects": false`, and for CSS. If another statement of the file loads the module anyway, or if TypeScript drops an unused import by itself, which it does without `verbatimModuleSyntax`, the statement goes completely. Only the module itself is looked at, not what it imports.
- **Left out (no row):** imports with a namespace or side-effect companion, two statements on one line, a comment inside or beside a statement over several lines, a comment or other code beside a statement on one line, and an edit that would not parse. Apply those by hand.

`include_type_only=true` adds `import type` statements and `type` specifiers; default is off.

## Detection (conservative)

- `.svelte`, `.astro` and `.mdx` files are left out, and so is a `.vue` file with a template in another language: Codemap reads their imports, but not the markup that uses them.
- Files of Rust are left out, and the answer says so: `cargo check` lists each `use` that a file doesn't need.
- Eligible rows are static `import` declarations whose specifiers are all `named` or `default` (no namespace or side-effect companion).
- A specifier is unused when no `"references"` row in the same file has `name = local_name` outside the import statement, and no `exports` row on the same file has that `local_name`.
- A property with the same name is no use: `Kind.RED` doesn't count for an imported `RED`.
- With `include_type_only=false` (the default), `import type` declarations and `type` specifiers are not reported.

## Names that are kept

- **`React` with classic JSX.** In a file with JSX, `React` (or the factory that `jsxFactory` or `@jsx` names) is kept unless the JSX is compiled the automatic way: a tsconfig with `jsx` set to `react-jsx`, `react-jsxdev` or `preserve`, or the matching pragma. A file without a tsconfig that says so keeps it. If your own build compiles `preserve` JSX the classic way, check `React` rows before you apply them.
- **Types in JSDoc of JavaScript files,** such as `@param {Name} x`. There they are the only types.
- **`{@link Name}`.** TypeScript counts it as a use, so the name stays. It is in `unused_names` and `link_only_names`. When a statement has nothing else to remove, its row has no edit, and apply passes it by.

## False positives (review required)

- Value used only via `import()` dynamic load, globals, or stringly dispatch — not in the references table.
- Specifier kept for side effects on the imported module (`import_specifiers` rows with `kind = 'side-effect'`).
- Type-only imports omitted by default; enable `include_type_only=true` when auditing types.

`auto_fixable: false` — always preview with `--format diff-json` or `--dry-run` before `--force`.
