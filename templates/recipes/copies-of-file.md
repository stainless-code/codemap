---
anchor: global
category: Code shape
identity:
  - copy_file
params:
  - name: target
    type: string
    required: true
    description: Project-relative file
  - name: row_limit
    type: number
    required: false
    default: 30
    no_limit: -1
    description: Maximum rows to return (default 30; -1 for all)
actions:
  - type: review-copies
    auto_fixable: false
    description: "The same code is in `copy_file`. Open both spans with `codemap snippet`."
---

Where else the code of a file is, such as before a fix.

```bash
codemap query --recipe copies-of-file --params target=src/auth.ts
```

Needs copied-code detection (`clones: { enabled: true }` in the config, or `codemap --with-clones`). Without it the answer is empty and a message says so. Each row is a span of the file (`line_start`, `line_end`) and a span that holds the same tokens (`copy_file`, `copy_line_start`, `copy_line_end`), longest first. Copies in tests are listed too. A span that lies inside a longer copy of the same file is not repeated. Runs found more than 100 times are not stored.

If the list is cut at `row_limit`, a message names the total.
