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
    description: "The file imports itself through other files; `path` is the shortest way back. Open a file on it with `codemap snippet` to see what the import is for."
---

Files grouped by import cycle when investigating circular dependencies.

One row for every file that imports itself through other files, with the shortest way back in `path`:

```text
src/cart.ts -> src/price.ts -> src/cart.ts
src/apps.ts -lazy-> src/setup.tsx -> src/apps.ts
```

An arrow means "imports". `-lazy->` is an `import()`, `-type->` a type-only import or re-export.

- **`kind`** is `static` when static imports alone form a cycle: these files load each other. It is `lazy` when each cycle through the file needs an `import()`, which runs later. A file with both is listed once, as `static`.
- **`cycle_id`** and **`cycle_size`**: files with the same id reach each other by such imports, directly or through others. A large group holds many cycles. `cycle_size` also counts files that are listed with a stronger, smaller group.

A gate, `--summary` and `--group-by` count cycles, not files.

`static` rows come first, then `lazy`, large groups before small ones.

```bash
codemap query --recipe circular-imports
codemap query --recipe circular-imports --params include_type_only=true
```

## Type-only imports

`import type`, `export type … from`, and imports and re-exports where every name has the keyword `type` don't count, because TypeScript removes them. The exception is `import { type A }` with `verbatimModuleSyntax`: it still loads the file, but isn't counted here. With `include_type_only=true` the files that are in a cycle only because of them are listed too, with `kind` = `type`. An import without the keyword `type` counts, even if it only brings types.

## In your own SQL

The table `module_cycles` holds all three kinds. To rank groups by size:

```sql
SELECT cycle_id, cycle_size, kind, MIN(path) AS example
FROM module_cycles
WHERE kind <> 'type'
GROUP BY cycle_id ORDER BY cycle_size DESC;
```

Only indexed files count, so packages from `node_modules` never form a cycle. Neither does a file that imports itself directly.
