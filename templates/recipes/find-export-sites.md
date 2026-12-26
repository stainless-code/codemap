---
anchor: symbol
category: Symbol & reference lookup
identity:
  - file_path
  - name
  - kind
params:
  - name: name
    type: string
    required: true
    description: Exported name, or the name before `as` or `export default` (`Card` for `export default function Card`). `default` lists exports named `default`.
actions:
  - type: navigate-to-export-sites
    description: "Each row is one export statement name (`file_path:line_start:column_start`). `is_re_export = 1` rows also say where the re-export ends (`to_file`, `to_name`); `truncated = 1` means it could not be followed to a definition."
---

Direct export and re-export positions when tracing how a binding leaves its module, and where a barrel binding is defined.

List every export site of a named binding: direct exports, re-exports (`export { x } from 'mod'`) and `export * from 'mod'` statements that pass the name on.

```bash
codemap query --recipe find-export-sites --params name=ProductCard
```

A row matches when the name is the exported one (`name`), the one before `as` or `export default` (`re_export_imported_name`), or the one the re-export ends at (`to_name`). So `name=Card` lists `export default function Card` (as `default`) and `export { default as ProductCard } from "./card"`. Different modules can export the same name; `file_path` and `to_file` tell them apart.

| Column                                 | Meaning                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `is_re_export`, `re_export_source`     | 1 and the module as written for re-exports                                                                             |
| `re_export_imported_name`              | The name in the source module, or the local name behind an `as` or default export                                      |
| `to_file`, `to_name`                   | Where the re-export ends. NULL for a direct export. `to_name` is `*` for `export * as X`, which ends at a whole module |
| `truncated`                            | 1 when the walk could not establish a definition. NULL for a direct export                                             |
| `line_start`, `column_start` (and end) | The exported name, or the statement for `export *`                                                                     |

A name that two `export *` targets define differently is left out, as TypeScript leaves it out. An unindexed star target contributes no names.

All re-exports of the project are in the `re_export_chains` table:

```sql
SELECT * FROM re_export_chains WHERE hops >= 3 ORDER BY hops DESC;
```

Chain depth is bounded at 10 hops.
