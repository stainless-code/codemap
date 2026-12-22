---
anchor: global
category: Apply / migrate
params:
  - name: from_kind
    type: string
    required: true
    description: Marker kind to replace (e.g. TODO).
  - name: to_kind
    type: string
    required: true
    description: New marker kind (e.g. FIXME).
  - name: in_file
    type: string
    required: false
    description: Optional file_path prefix filter.
actions:
  - type: replace-marker-kind
    auto_fixable: true
    description: Replace marker kind token in marker line content.
    command: codemap apply replace-marker-kind --params from_kind={{from_kind}},to_kind={{to_kind}},in_file={{in_file}} --yes
---

Marker token replacement edit rows when changing the category of tracked work.

Replaces one marker word with another (e.g. `TODO` → `FIXME`) at its exact column.

In JavaScript and TypeScript only markers in comments change. `const TODO = 1` and `"TODO: text"` stay, although `markers-by-kind` lists them. In a file with a syntax error some comments can be missed.

```bash
codemap query --recipe replace-marker-kind --params from_kind=TODO,to_kind=FIXME --format diff
codemap apply replace-marker-kind --params from_kind=TODO,to_kind=FIXME --yes
```
