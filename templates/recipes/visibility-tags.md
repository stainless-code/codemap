---
anchor: global
category: Symbol & reference lookup
params:
  - name: visibility
    type: string
    required: false
    default: ""
    description: Only this tag - public, private, internal, alpha or beta (default all)
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Only files whose path starts with this text, such as src/lib/ (default all)
  - name: row_limit
    type: number
    required: false
    default: 100
    description: Maximum rows to return (default 100; -1 for all)
actions:
  - type: inspect-visibility-tag
    description: "Symbols with a JSDoc visibility tag; `visibility` is the tag's value (`public`, `internal`, `private` or as written)."
---

Symbols with a JSDoc `visibility` tag, by file and line, up to `row_limit` (default 100).

The `visibility` column is structured (parsed at index time, not regex on `doc_comment`).

```bash
codemap query --recipe visibility-tags --params visibility=internal,path_prefix=src/api/
```

Rows come by file and line, up to `row_limit` (default 100). Narrow with `visibility` and `path_prefix` when there are more.
