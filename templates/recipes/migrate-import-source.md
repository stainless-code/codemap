---
anchor: global
category: Apply / migrate
params:
  - name: old_source
    type: string
    required: true
    description: Import source path to replace (exact match).
  - name: new_source
    type: string
    required: true
    description: Replacement import source path.
  - name: in_file
    type: string
    required: false
    description: Optional file_path prefix filter.
actions:
  - type: migrate-import-source
    auto_fixable: true
    description: Rewrite import source string on the import line.
    command: codemap apply migrate-import-source --params old_source={{old_source}},new_source={{new_source}} --yes
---

Import source edit rows when moving consumers to a different module path.

Changes the module name of each `import` and `require("…")` that matches exactly, at its exact column: `import react from "react"` keeps the name `react`. Imports over several lines and `@import` in CSS work too.

`export … from "…"` and `import("…")` stay as they are. `codemap apply` lists them in `skipped_uses`.

```bash
codemap apply migrate-import-source --params old_source=~/api/client,new_source=~/api/client-v2 --dry-run
codemap apply migrate-import-source --params old_source=~/api/client,new_source=~/api/client-v2,in_file=src/components --dry-run
```
