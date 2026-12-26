---
anchor: global
category: Symbol & reference lookup
identity:
  - name
  - kind
params:
  - name: entry
    type: string
    required: true
    description: Project-relative file, or the name or subpath of a package of the project (`@scope/pkg`, `@scope/pkg/sub`)
  - name: row_limit
    type: number
    required: false
    default: 500
    no_limit: -1
    description: Maximum rows to return (default 500; -1 for all)
actions:
  - type: review-public-api
    auto_fixable: false
    description: "Consumers can import this name. `file_path` and `line_start` point at its declaration."
---

What a file or a package of the project exports, through every re-export.

```bash
codemap query --recipe public-api --params entry=src/index.ts
codemap query --recipe public-api --params entry=@scope/pkg/utils
```

`file_path` and `line_start` point at the declaration where the chain of re-exports can be followed. A package is found through its `exports`, `main`, `module` or `types`; an entry that names a build output is looked up under `src/`.

A row named `*` is an `export * from` that leads outside the index, such as into a library: its names are not listed. `export =` and `declare module` are not read.

A chain of `export *` is followed over 20 files.

If the list is cut at `row_limit`, a message names the total.
