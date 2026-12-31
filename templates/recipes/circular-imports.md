---
anchor: global
category: Graphs & types
identity:
  - file_path
group:
  column: cycle_id
  noun: cycle
params:
  - name: include_type_only
    type: boolean
    required: false
    default: false
    description: When true, also list cycles that exist only through type-only imports.
actions:
  - type: review-import-cycle
    auto_fixable: false
    description: "The file imports itself through other files; `path` is the shortest way back, and `line_start` the import where it begins. Look there at what the file needs from the next one."
---

Files that import themselves through other files, grouped by cycle, with the shortest way around.

One row for every file that imports itself through other files, with the shortest way back in `path`:

```text
src/cart.ts -> src/price.ts -> src/cart.ts
src/apps.ts -lazy-> src/setup.tsx -> src/apps.ts
```

`line_start` is the line of the first import on this way, so in `src/cart.ts` the one of `src/price.ts`. To break the cycle, one of the imports on the way has to go.

An arrow means "imports". `-lazy->` is an `import()`, `-type->` a type-only import or re-export.

- **`kind`** is `static` when static imports alone form a cycle: these files load each other. It is `lazy` when each cycle through the file needs an `import()`, which runs later. A file with both is listed once, as `static`.
- **`cycle_id`** and **`cycle_size`**: files with the same id reach each other by such imports, directly or through others. A large group holds many cycles. `cycle_size` also counts files that are listed with a stronger, smaller group.

**In Python** a cycle can run through a file that no import names. `from .sub.x import f` runs `sub/__init__.py` first, so `a.py -> sub/__init__.py -> a.py` is a cycle if that file imports `a.py`. `line_start` is then the import that leads into the package.

A gate, `--summary` and `--group-by` count cycles, not files. A gate with the scope `introduced` counts only new cycles: it names a file that joins an old one, but doesn't count it.

`static` rows come first, then `lazy`, large groups before small ones.

```bash
codemap query --recipe circular-imports
codemap query --recipe circular-imports --params include_type_only=true
```

## Type-only imports

Imports and re-exports that bring only types don't count, because TypeScript removes them. With `include_type_only=true` the files that are in a cycle only because of them are listed too, with `kind` = `type`.

- **With the keyword `type`:** `import type`, `export type … from`, and `{ type A }` when every name has it. The last one still loads the file with `verbatimModuleSyntax`, but isn't counted here.
- **Without it:** when a TypeScript file takes only names that lead to an interface or a type alias, also through re-exports.
- **What still counts:** a class or an enum, also when it is only used as a type, a default import, `import * as`, `export *`, a name that Codemap can't find, and every import in a JavaScript, `.vue`, `.svelte`, `.astro` or `.mdx` file.
- **With `verbatimModuleSyntax`** in the tsconfig of the file, only the keyword decides, because TypeScript then keeps the import. The same goes for the older `importsNotUsedAsValues` with `preserve` or `error`.

## In your own SQL

The table `module_cycles` holds all three kinds. To rank groups by size:

```sql
SELECT cycle_id, cycle_size, kind, MIN(path) AS example
FROM module_cycles
WHERE kind <> 'type'
GROUP BY cycle_id ORDER BY cycle_size DESC;
```

Only indexed files count, so packages from `node_modules` never form a cycle. Neither does a file that imports itself directly.
