---
anchor: global
category: Graphs & types
identity:
  - file_path
params: []
actions:
  - type: navigate-to-definition
    description: "Each row is a barrel file (re-exports only, no local value symbols)."
---

Files consisting entirely of re-exports when auditing barrel modules.

Every export of such a file is a re-export, and it defines no values of its own. `re_exports` counts them; `export * from` is one. `has_side_effects` = 1: it also does something when it is loaded, so it can't simply go.

```bash
codemap query --recipe find-barrel-files
```
