---
anchor: global
category: Graphs & types
params:
  - name: row_limit
    type: number
    required: false
    default: 10
    description: Maximum rows to return (default 10; -1 for all)
actions:
  - type: inspect-fan-out
    description: "Files by dependency count, highest first; `sample_targets` names the first five imported files, by path."
---

Files ranked by dependency count (`deps`), highest first, up to `row_limit` (default 10).

`sample_targets` names the first five files, by path. The `dependencies` table aggregates static imports, `export … from` barrel re-exports, and resolved dynamic `import()` edges, with provenance in `dependencies.kind`.

```bash
codemap query --recipe fan-out
codemap query --recipe fan-out --params row_limit=50
```
