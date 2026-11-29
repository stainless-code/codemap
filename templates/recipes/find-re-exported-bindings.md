---
anchor: global
category: Symbol & reference lookup
params: []
actions:
  - type: navigate-to-reference
    description: "Each row is a binding resolved through a re-export chain (Tier 2.1 / Tier 6)."
---

References resolved through re-exports when tracing consumers across barrels.

List identifier references whose binding resolved via a re-export chain (`resolution_kind = 're-exported'`).

```bash
codemap query --recipe find-re-exported-bindings
```
