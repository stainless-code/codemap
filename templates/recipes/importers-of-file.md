---
anchor: file
plan_scope: importers
category: Graphs & types
identity:
  - file_path
  - kind
params:
  - name: target
    type: string
    required: true
    description: Project-relative file
  - name: row_limit
    type: number
    required: false
    default: 200
    no_limit: -1
    description: Maximum rows to return (default 200; -1 for all)
actions:
  - type: review-importers
    auto_fixable: false
    description: "This file imports the target: how (`kind`), where (`line_start`), and which names it takes."
---

Which files import a file, and which names they take.

```bash
codemap query --recipe importers-of-file --params target=src/utils/date.ts
```

One row per importing file and `kind`: `import`, `require`, `re-export`, `dynamic`, `type` (`import("./x").Shape` in a type), `package` for a file of the same Go package, which uses the names without an import, or `name` for a file of Rust that has them through `use other::*` or `#[macro_use]`. A `mod` line is none. `names` is empty for a side-effect import, a `require` and an `import()`. Only direct importers are listed: a file that imports through a barrel imports the barrel, which shows up as `re-export`.

If the list is cut at `row_limit`, a message names the total.
