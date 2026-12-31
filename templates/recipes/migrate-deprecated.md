---
anchor: symbol
category: Apply / migrate
identity:
  - file_path
  - before_pattern
  - after_pattern
  - location_kind
params:
  - name: symbol
    type: string
    required: true
    description: Name of the deprecated symbol.
  - name: replacement
    type: string
    required: true
    description: New name (`clock`) or path (`Date.now`).
  - name: in_file
    type: string
    required: false
    description: Only edits in this file, or in the files of this folder.
  - name: require_deprecated
    type: boolean
    required: false
    default: true
    description: When true (default), the symbol must have @deprecated in its doc comment.
  - name: replacement_from
    type: string
    required: false
    default: ""
    description: The module that exports the replacement, when its callers have to import it - a file of the project or a package.
actions:
  - type: migrate-deprecated
    auto_fixable: false
    description: Change the imports and uses of a deprecated symbol to its replacement.
    command: codemap apply migrate-deprecated --params symbol={{symbol}},replacement={{replacement}} --dry-run --force
---

Usage replacement edit rows when migrating callers away from a deprecated identifier.

Diff-shape rows to **migrate usages** of a deprecated symbol to a replacement identifier. Pairs with read-only [`deprecated-symbols`](./deprecated-symbols.sql) for discovery.

```bash
codemap query --recipe deprecated-symbols --format diff-json
codemap query --recipe migrate-deprecated --params symbol=now,replacement=Date.now --format diff-json
codemap query --recipe migrate-deprecated --params symbol=now,replacement=Date.now,in_file=src/utils --format diff-json
codemap apply migrate-deprecated --params symbol=now,replacement=Date.now --dry-run
codemap apply migrate-deprecated --params symbol=now,replacement=Date.now,require_deprecated=false --dry-run --force
```

## A replacement from another module

With `replacement_from`, each file also gets the import that it needs. It is a file of the project or a package:

```bash
codemap apply migrate-deprecated --params symbol=now,replacement=clock,replacement_from=src/lib/clock.ts --dry-run --force
codemap apply migrate-deprecated --params symbol=formatDate,replacement=format,replacement_from=date-fns --dry-run --force
```

- **The new import is written like the old one:** relative or by an alias, with or without an ending, with its quotes, and as `import type` where only types are used.
- **An import of that module that is there already gets the name too.** No second one appears.
- **The old import goes** if nothing else in the file needs it. A line that becomes empty stays: run your formatter.
- **A file stays whole** and is listed with a reason if the new name already means something else in it, if it loads modules with `require`, or if no import leads from there to the module.
- **The replacement itself** may go on using the old symbol, and is listed.
- **A cycle** that a new import closes is listed.

A default export as the replacement isn't supported.

## What it changes

Each row names an exact column and a whole name, so `nowish` stays as it is when you migrate `now`.

- **A plain name** (`replacement=clock`): the import, and every use behind it. `import { now as n }` becomes `import { clock as n }`, `{ now }` becomes `{ now: clock }`, `L.now()` becomes `L.clock()`. Your replacement must be exported by every module that the changed imports name, directly or with `export *`.
- **A path** (`replacement=Date.now`): every use, also behind an alias, a default import or a namespace. An imported `clock` in `clock.now` counts only if the file of the deprecated symbol imports the same one. The import stays. Remove it with [`unused-imports`](./unused-imports.md).
- If a file already imports the replacement, only the uses change, and the old import stays.

`.vue`, `.svelte`, `.astro` and `.mdx` files stay as they are, because Codemap reads only their imports. `codemap apply` lists the lines with the name in those that import it.

The deprecated declaration, the uses inside it and its exports stay. The replacement stays too, so `clock() { return now(); }` never calls itself.

## What it leaves alone

`codemap apply` names file and line of these places in `skipped_uses` (also in the terminal, over MCP and HTTP). `codemap query` only returns the edits.

- Files where the new name already means something else, such as a file with a `Date` of its own for `Date.now`, or that export the old name (`import { now }` + `export { now }`). Such a file is left whole.
- Default imports, when the replacement is a plain name.
- `export { now } from "./a"` in a barrel that does not export the replacement, and the imports through it.
- Files that would get the name of a type for a value, or of a value for a type.
- Uses in the deprecated file itself, when the replacement is not declared or imported there.
- Uses right in a `namespace` block, and the dynamic uses that [`rename-preview`](./rename-preview.md) lists.

## What stops it

`codemap apply` changes nothing and says why when

- the replacement is not a name (`clock`) or a path (`Date.now`);
- a changed import, or a member of `import * as`, would take a plain-name replacement from a module that doesn't export it;
- no top-level symbol with this name is `@deprecated`. With `require_deprecated=false` every exported symbol with this name counts;
- another declaration with the same name in the same file is not `@deprecated` (`const T` + `type T`). One import names both. `require_deprecated=false` migrates both;
- it is a class member. codemap can't find every use of those.
