---
anchor: global
category: Apply / migrate
identity:
  - file_path
  - before_pattern
  - after_pattern
  - location_kind
params:
  - name: old
    type: string
    required: true
    description: The name now.
  - name: new
    type: string
    required: true
    description: The new name.
  - name: kind
    type: string
    required: false
    description: The kind of the definition that is meant, such as `function` or `class`. A type and a value with the same name in the same place are renamed together.
  - name: in_file
    type: string
    required: false
    description: Only edits in this file, or in the files of this folder. The definition itself may be outside of it.
  - name: include_tests
    type: boolean
    required: false
    default: true
    description: Also change test files.
  - name: include_re_exports
    type: boolean
    required: false
    default: true
    description: When false, leave out files that pass the name on (`export … from`).
  - name: define_in
    type: string
    required: false
    description: The file with the definition that is meant. Things with the same name in other files are left alone.
  - name: define_line
    type: number
    required: false
    description: With `define_in`, the line of the name in the definition that is meant, when the file has several.
actions:
  - type: apply-rename
    auto_fixable: true
    description: Apply rename hunks via codemap apply after reviewing the diff preview.
    command: codemap apply rename-preview --params old={{old}},new={{new}},define_in={{define_in}} --yes
---

Symbol rename edit rows across definitions and consumers when reviewing a rename before applying it.

Read-only diff preview for symbol renames (definitions, imports, alias specifiers, call sites, binding references, namespace members, barrel consumers, optional re-exports).

```bash
codemap query --recipe rename-preview \
  --params old=usePermissions,new=useAccess,kind=function \
  --format diff
```

## What v1 covers

- Definition lines from `symbols`. `kind` picks a declaration, and every declaration with the same name in the same scope goes with it (`const T` and `interface T`), because one import names them all. Nothing matches, nothing is edited.
- Named import specifiers from `import_specifiers` when `imports.resolved_path` points at the target symbol file — including aliased ones (`import { fn as g }`): the `imported_column` token is renamed, so `fn` → `newName` and every `g` use stays byte-identical.
- Call sites and other uses that resolve to the renamed symbol. A call to a package function with the same name stays as it is.
- Re-exports (`export { fn } from "./lib"`, `export { fn as g } from "./lib"`) when `include_re_exports` is true (default), at the exact name on the line.
- Shorthand keeps its key: `{ size }` becomes `{ size: count }`, and `const { size = 1 } = o` becomes `const { size: count = 1 } = o`.
- Barrel **consumer** import specifiers (`barrel_import_rows`) from `import_specifiers` when `resolved_path` is the barrel file and `re_export_chains` links the specifier to the target symbol. The original named token is renamed, so aliased and multi-line statements work as for direct imports.
- Namespace-member usages (`namespace_member_rows`): `import * as L from "./lib"; L.fn()` renames to `L.newName`, and `L?.fn()` to `L?.newName`. One row per member token, emitted only when the receiver resolves to the namespace import. The pattern is receiver-qualified (`L.fn`, or `L?.fn` for a two-column gap) and addressed at the receiver, so a homonym reached through a different receiver on the same line keeps its name. It resolves through `re_export_chains` too, so `import * as L from "./barrel"; L.fn()` (star barrel) works. A two-column row is emitted only with a per-occurrence proof that the separator is `?.` (that member occurrence's own `is_optional_member = 1` reference fact; an optional call like `L.fn?.()` does not count) — see the limits below.
- Types behind an import in a type (`import("./lib").Fn`, `typeof import("./lib").fn`, `location_kind` `import_type`), also through a barrel and with type arguments. `import("./lib")["Fn"]` is listed instead.
- Uses of an import follow only when that import is renamed. With `import List from "./List"` (a default import) the name belongs to the importing file, so it stays.
- JSX tags, opening and closing, also behind a namespace import (`<UI.Panel>`). `<Menu.Panel>` on an object that is not a namespace import stays.
- Class members (methods, getters, properties), enum members, type parameters and other names that only look the same stay as they are.

There is one row per name in the source, and each carries its `column_start` (0-based); for a namespace member it is the column of the receiver. A `column_start` addresses only that exact occurrence: if the line no longer holds the pattern at that column, `apply` reports `line content drifted` and writes nothing — it never falls back to another occurrence on the line (a second call, a string literal), which would silently edit the wrong one.

Several rows may land on one line (`fn(fn(x))`; an import specifier can share a line with a call). `apply` rewrites the line right-to-left across the claimed columns, so every addressed occurrence changes — see **Apply wiring** in [`architecture.md` § CLI usage](../../docs/architecture.md#cli-usage).

## What `codemap rename` refuses

These stop the run with an error and change nothing. The same holds for `codemap apply rename-preview`, MCP and HTTP. `codemap query --recipe rename-preview` returns the rows it finds, and a message with the reason when one of these holds. `codemap apply --rows` and its MCP and HTTP twin write exactly the rows they get, without these checks.

- A new name that is not valid, is a reserved word (also one that is only a word in some places, such as `async` in `for (async of list)`), or already means something else in the same scope, in an edited file, in a barrel that exports the symbol, or in another TypeScript file without imports and exports. A type and a value may share a name.
- An old name, `define_in` file or `kind` that does not exist, and a path outside the project.
- Class members, constructor parameters that are also properties, exported members of a TypeScript namespace and what it passes on with `export type { T }`, global declarations and the `JSX` namespace. Codemap can't find all their uses. A name that a namespace does not export is renamed.
- A declaration inside `declare module "x"`, unless the renamed symbol comes from `x`.
- A type parameter of an interface or class with more than one declaration, because all of them must use the same names.
- A symbol whose own file has a syntax error.
- With `define_in`, a file with several definitions of the name (say a module constant and a variable or parameter of a function). The message lists them. Add `define_line` (`--define-line`), or `kind` when only one has that kind.

## What `codemap rename` lists

`skipped_uses` (also in the terminal, over MCP and HTTP) names file and line of possible uses that were left alone. The exit code does not change.

- Dynamic imports, `require` and mocks: `(await import("./lib")).fn()`, `import lib = require("./lib"); lib.fn()`, `const { fn } = require("./lib")`, `vi.mock("./lib", () => ({ fn }))`, `vi.spyOn(L, "fn")`. After `const { fn } = await import("./lib")` the later uses of `fn` are listed too. They stay right if you write `{ newName: fn }`. Without `define_in`, that variable has the old name too: it becomes `{ newName }` with all its uses if `./lib` is certain to have the symbol, and stays as it is otherwise.
- Members behind a nested namespace (`export * as core from "./lib"`, then `z.core.fn`), and other spellings of a namespace member (`L!.fn`, `L .fn`, `wrap(L).fn`).
- The place where a module object is stored, like `{ users }` or `[L]` with `import * as users from "./users"`. Uses such as `api.users.fn()` can't be followed from there.
- Imports and re-exports of the project's own packages that do not lead to their source, when that package can export the name. They lead to a build whose source isn't certain (`./dist/bundle.js`), to a copy in `node_modules`, or they do not resolve (not built yet, or a custom condition in `exports`). Later uses of the imported name are listed too, and so are imports through a barrel that re-exports such a package.
- `declare module "./lib" { interface T {} }` when `T` is renamed.
- Uses of a name that a file without imports and exports declares for the whole project (`interface Env` in a `.d.ts` file).
- Types and parameter names in JSDoc comments (`@param {T} name`) of edited files, and `import("./lib").T` in the JSDoc of any JavaScript file.
- With `define_in`, the other half of a declaration file: for `lib.d.ts` the places that belong to `lib.js`, and the other way round.
- Places that `in_file`, `include_tests` or `include_re_exports` left out.
- Lines with the name in a file that has a syntax error.
- Files that can't be read, on line 1 and with a `reason`, when other files can see the symbol.
- Lines with the name in `.vue`, `.svelte`, `.astro` and `.mdx` files, when other files can see the symbol. Codemap reads only the imports of these files, so it doesn't edit them: a renamed import would leave the template with the old name.

## What v1 does not cover

- Dynamic imports with a computed path (``import(`./${name}`)``).
- In plain JavaScript files without imports and exports, a clash with a global of another such file.
- String literals, comments (except types in JSDoc), dynamic dispatch (`obj[name]`), template-literal property access.
- JSX attribute renames (use `migrate-jsx-prop`).
- The name a file gives to a default import.
- Multi-hop barrel chains beyond `re_export_chains` materialisation.
- Namespace re-export names (`export * as ns from "./lib"`): `ns` is not a symbol. Uses like `ns.fn()` are listed when `fn` is renamed.
- A namespace receiver more than two columns from its member (`L ?. fn`, or `L` on one line and `.fn()` on the next) — the site is skipped rather than edited.
- A two-column gap without a per-occurrence `?.` proof — `String(L?.fn)` cannot be told apart from `wrap(L).fn`, and an unrelated `L.fn()` on the same line must not lend the proof — so it is skipped.
- A two-column gap other than `?.` (`L .fn`, `L. fn`, `L!.fn`, `wrap(a, L).fn`, `[L].fn`, `L .fn?.()`, `L!.fn?.()`) gets no row. It stays byte-identical; the rest of the rename still applies. `codemap rename` / `codemap apply rename-preview` list these skipped namespace-member uses by file and line (`skipped_uses` in `--json`, also over MCP and HTTP) so you can check them by hand (`wrap(L).fn` may be a different `fn`) — the exit code is unchanged. Uses the index cannot know (strings, comments, dynamic dispatch) are not listed.
- `before_pattern` occurrences beyond the rows on the line: one row edits one occurrence.

Use `rg oldName` for literals/comments. Pair with `find-symbol-references` for audit-only views of binding sites.

**Homonyms:** pass `define_in=src/path/to/definition.ts` (same anchor as `find-symbol-references` definition `file_path`), and `define_line` when that file has several definitions of the name, so only that symbol's definitions, imports, binding-resolved call sites, binding-resolved JSX tags and namespace members appear — bare `old`/`new` still unions every homonym in the index. Namespace-member rows are anchored on the module the namespace import resolves to, so `import * as L from "./other"; L.fn()` stays out of a rename scoped to the file that defines the other `fn`.
