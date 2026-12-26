---
anchor: global
category: Code shape
measure:
  column: body_line_count
  things: functions
  path: file_path
  name: name
identity:
  - file_path
  - parent_name
  - name
params:
  - name: min_lines
    type: number
    required: false
    default: 50
    no_limit: 0
    description: Smallest body to list, in source lines (default 50)
  - name: path_prefix
    type: string
    required: false
    default: ""
    no_limit: ""
    description: Only files whose path starts with this text, such as src/lib/ (default all)
  - name: row_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: review-large-function
    auto_fixable: false
    description: "The function has `body_line_count` lines. `complexity` and `nesting_depth` say how much it branches and nests."
---

Functions and methods by length, longest first, with their complexity; from 50 lines up, top 50 by default.

```bash
codemap query --recipe large-functions
codemap query --recipe large-functions --params min_lines=100,path_prefix=src/lib/
```

Body line count = `line_end - line_start + 1` for function-shaped symbols. `param_count` is the function's parameter count. NULL for non-function symbols (consts, types, interfaces).

`--position` adds where `body_line_count` stands among all functions in the project, tests apart from other code; `--base <ref>` adds what it was before your change. `codemap skill recipes` defines the columns.

```bash
codemap query --recipe large-functions --position --base main
```
