---
anchor: symbol
category: Symbol & reference lookup
params:
  - name: callee
    type: string
    required: true
    description: Callee name, or its last part (`foo` also finds `obj.foo` and `this.foo`).
actions:
  - type: navigate-to-call-sites
    description: "Each row carries `file_path:line_start:column_start` for IDE / agent navigation; column-precise per R.6 (callee identifier token, not the surrounding CallExpression)."
---

Parse-resolved call sites with precise positions when locating calls to a function.

List every parse-resolved call site of a named function with column-precise position (excludes `provenance = 'heuristic'` — same Moat-A filter as `call-path`). Foundation for app-wide rename and replace-deprecated-call recipes (Tier 6 extension of `rename-preview`). For callback-synthesis edges, query `calls` rows with `provenance = 'heuristic'`. The list goes by name, so it also has calls of a library's function or a test framework's global with that name; `calls.callee_resolution_kind` is `library` for those.

```bash
codemap query --recipe find-call-sites --params callee=createClient
```

Every call is a row. A name also matches the last parts of a longer one, so `insertImages` finds `this.insertImages()` and `editor.insertImages()`. Such rows can be calls of different functions; `callee_name` shows what was written. Give more parts to narrow the search:

```bash
codemap query --recipe find-call-sites --params callee=Date.now
codemap query --recipe find-call-sites --params callee=this.foo
```

`column_start` / `column_end` are byte offsets within `line_start` (0-indexed; end is one-past-last per R.6 + LSP `Location` convention).
