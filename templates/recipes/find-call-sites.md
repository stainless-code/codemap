---
anchor: symbol
category: Symbol & reference lookup
identity:
  - file_path
  - caller_name
  - caller_scope
  - callee_name
params:
  - name: callee
    type: string
    required: true
    description: Callee name, or its last part (`foo` also finds `obj.foo` and `this.foo`).
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix, for example a folder such as apps/web/ (default ""; a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 200
    no_limit: -1
    description: Maximum rows to return (default 200; -1 for all)
actions:
  - type: navigate-to-call-sites
    description: "`file_path`, `line_start` and `column_start` point at the name of the called function."
---

Parse-resolved call sites with precise positions when locating calls to a function.

List every parse-resolved call site of a named function with column-precise position that is written in the code. The list goes by name, so it also has calls of a library's function or a test framework's global with that name; `calls.callee_resolution_kind` is `library` for those.

```bash
codemap query --recipe find-call-sites --params callee=createClient
```

Every call is a row. A name also matches the last parts of a longer one, so `insertImages` finds `this.insertImages()` and `editor.insertImages()`. Such rows can be calls of different functions; `callee_name` shows what was written. Give more parts to narrow the search:

```bash
codemap query --recipe find-call-sites --params callee=Date.now
codemap query --recipe find-call-sites --params callee=this.foo
```

`store["save"]()` is listed as `store.save`. `store[key]()` is a row with `callee_name` `store[key]`, so a search for `save` doesn't find it. `codemap impact` names it where it may call the function.

Only what is written as a call is in the list, under the name in front of its `()`. So `<Save />`, `@Save` without `()` and a tagged template are not in it, `save.call(null)` is `save.call`, and `this.#save()` is `this.save`. A `super()` has no row. `codemap impact` counts components and uses without a call too.

In a `.vue`, `.svelte`, `.astro` or `.mdx` file, Codemap reads only the imports. If a call by this name is written in one, a message says in how many lines, and `codemap search` finds them.

A common name has thousands of calls. Ask for one folder, or for all rows:

```bash
codemap query --recipe find-call-sites --params callee=get,path_prefix=src/api/
codemap query --recipe find-call-sites --params callee=get,row_limit=-1
```

If the list is cut at `row_limit`, a message names the total.

`column_start` / `column_end` are columns in `line_start`, counted from 0 in UTF-16 units as editors do. The end is one past the last.
