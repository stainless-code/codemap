---
anchor: global
category: Smells & quality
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
actions:
  - type: review-large-function
    auto_fixable: false
    description: "Long functions ranked by length. Combine with `complexity` (cyclomatic) to find the ones that are both long AND branchy — those are the highest-priority refactor targets."
---

Functions ranked by body size with complexity metrics when looking for extraction candidates.

Functions, arrows, and methods whose `body_line_count` is at least `min_lines` (default 50), ranked by size — top 50 returned (`LIMIT 50` in the SQL). Joins with `complexity` (already on the row) so you can spot the ones that are both long and branchy in a single scan.

```bash
codemap query --recipe large-functions
codemap query --recipe large-functions --params min_lines=100,path_prefix=src/lib/
```

Body line count = `line_end - line_start + 1` for function-shaped symbols. `param_count` is the function's parameter count. NULL for non-function symbols (consts, types, interfaces).

For deeper refactor signals, combine with `refactor-risk-ranking`.
