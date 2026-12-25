---
anchor: global
category: Graphs & types
measure:
  column: deps
  things: importing files
  path: from_path
params:
  - name: row_limit
    type: number
    required: false
    default: 10
    no_limit: -1
    description: Maximum rows to return (default 10; -1 for all)
actions:
  - type: review-fan-out
    description: "This file imports `deps` files. `sample_targets` has the first five; the table `dependencies` has all of them."
---

Files by how many files they import, highest first; top 10 by default.

`deps` counts static imports, `export … from` re-exports, and dynamic `import()` with a known target (`dependencies.kind` tells them apart). `sample_targets` names the first five, by path. The recipe `fan-in` counts the other direction.

`--position` adds where `deps` stands among all files that import at least one other in the project, tests apart from other code; `--base <ref>` adds what it was before your change. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe fan-out --position --base main
```
