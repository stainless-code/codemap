---
anchor: global
category: CI / dead code / boundaries
params: []
actions:
  - type: navigate-to-definition
    description: "Each row is a side-effect-only import occurrence."
---

Imports without bindings when auditing initialization-only dependencies.

Side-effect-only import statements (`import "./mod"` with no bindings).

```bash
codemap query --recipe find-side-effect-imports
```

`import_id` FK links each row to the parent `imports` row.
