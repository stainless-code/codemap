---
anchor: global
category: Graphs & types
identity:
  - path
params: []
actions:
  - type: navigate-to-definition
    description: "Each row is a barrel file (re-exports only, no local value symbols)."
---

Files consisting entirely of re-exports when auditing barrel modules.

List files flagged `is_barrel = 1` — every export is a re-export and the file defines no local value symbols.

```bash
codemap query --recipe find-barrel-files
```
