---
anchor: global
category: Symbol & reference lookup
identity:
  - package
  - name
params:
  - name: package
    type: string
    required: false
    default: ""
    description: A library, such as `zod`. Without it the libraries are listed
  - name: row_limit
    type: number
    required: false
    default: 200
    no_limit: -1
    description: Maximum rows to return (default 200; -1 for all)
actions:
  - type: review-package-usage
    auto_fixable: false
    description: "`files` files take this name from the library, or import the library when no `package` is given."
---

Which libraries the project uses, or which names of one library, and in how many files.

```bash
codemap query --recipe package-usage
codemap query --recipe package-usage --params package=zod
```

Imports, `export … from`, `require` and literal `import()` count. Node built-ins and the project's own packages are left out. `name` is `default` for a default import, `*` for a namespace import, and `(require)`, `(lazy)` or `(side effect)` when no name is given. `type_only_files` counts imports only: a re-export (`export type … from`) counts as a use at runtime. An alias that could not be resolved can show up as a library.

If the list is cut at `row_limit`, a message names the total.
