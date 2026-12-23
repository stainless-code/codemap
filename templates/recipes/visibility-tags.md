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
actions:
  - type: flag-non-public
    description: "Treat as not part of the public API unless visibility = 'public': don't import from package consumers; check the visibility tag before extending re-exports."
---

Symbols with JSDoc API exposure annotations when checking API exposure before adding consumers.

Useful for agents to know what is _not_ part of the public API before suggesting imports or extending re-exports. The `visibility` column is structured (parsed at index time, not regex on `doc_comment`).

```bash
codemap query --recipe visibility-tags --params visibility=internal,path_prefix=src/api/
```

The first 100 rows by file and line. Narrow with the parameters when there are more.
