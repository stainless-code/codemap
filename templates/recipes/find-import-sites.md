---
anchor: symbol
category: Symbol & reference lookup
identity:
  - file_path
  - source
  - imported_name
  - local_name
params:
  - name: imported_name
    type: string
    required: true
    description: The name that the module exports, `foo` in `import { foo as bar }`.
  - name: module
    type: string
    required: false
    description: Module specifier as written (`./button`, `react`) or project-relative path of the target file (`src/button.ts`), which also matches imports through re-exports. Omit to list imports of the name from every module.
actions:
  - type: navigate-to-import-sites
    description: "`file_path`, `line_start` and `column_start` point at the name that the file uses for the import. `is_type_only` = 1 for a type import (`import { type Foo }`)."
  - type: apply-migrate-import-source
    description: "Rewrite import module path — fill `{{row.source}}` with the row's `source`, NEW_SOURCE with the target module path."
    command: codemap apply migrate-import-source --params old_source={{row.source}},new_source=NEW_SOURCE --dry-run
---

Every import of a name, with line, column, and the name it has in that file.

`codemap show` finds the definition, `find-export-sites` the exports, `find-call-sites` the calls.

```bash
codemap query --recipe find-import-sites --params imported_name=usePermissions
codemap query --recipe find-import-sites --params imported_name=Button,module=src/ui/button.tsx
codemap query --recipe find-import-sites --params imported_name=useState,module=react
```

Without `module`, rows cover every import of that name, also from unrelated modules. A target file matches the imports that resolve to it. An import that could not be resolved, such as a package name with no `paths` entry in that file's `tsconfig.json`, is only matched by its specifier.

`is_type_only = 1` marks the specifier as type-only (`import type { X }` or `import { type X }`). `kind` distinguishes `named` / `default` / `namespace` (side-effect imports have no specifiers).
