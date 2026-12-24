---
anchor: global
category: Duplication, size & code shape
params:
  - name: min_lines
    type: number
    required: false
    default: 50
    description: Smallest body to list, in source lines (default 50)
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Only files whose path starts with this text, such as src/lib/ (default all)
  - name: row_limit
    type: number
    required: false
    default: 50
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: inspect-large-functions
    auto_fixable: false
    description: "Function-shaped symbols by body size in lines, highest first; `complexity` and `nesting_depth` are columns of the same row."
---

Function-shaped symbols by body size in lines, highest first, restricted by `min_lines` (default 50) and `path_prefix`, up to `row_limit` (default 50).

Functions, arrows, and methods whose `body_line_count` is at least `min_lines` (default 50), ranked by size. `complexity` and `nesting_depth` are columns of the same row.

```bash
codemap query --recipe large-functions
codemap query --recipe large-functions --params min_lines=100,path_prefix=src/lib/
```

Body line count = `line_end - line_start + 1` for function-shaped symbols. `param_count` is the function's parameter count. NULL for non-function symbols (consts, types, interfaces).
