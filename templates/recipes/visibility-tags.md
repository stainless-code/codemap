---
anchor: global
category: Symbol & reference lookup
identity:
  - file_path
  - name
  - kind
  - visibility
  - signature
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
    no_limit: -1
    description: Maximum rows to return (default 100; -1 for all)
actions:
  - type: review-visibility
    description: "The JSDoc comment of this symbol has the tag in `visibility`, such as `internal` for `@internal`."
---

Symbols with a JSDoc tag that says who may use them, such as `@internal`, by file and line; 100 by default.

The `visibility` column is structured (parsed at index time, not regex on `doc_comment`).

```bash
codemap query --recipe visibility-tags --params visibility=internal,path_prefix=src/api/
```
