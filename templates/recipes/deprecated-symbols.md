---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - name
  - kind
  - used_in
params:
  - name: places
    type: boolean
    required: false
    default: false
    description: "List every use, with the function and component around it, instead of one row per deprecated thing."
actions:
  - type: review-deprecated-uses
    description: "A declaration marked `@deprecated`; `uses` counts how often it is still used, and `reason` says how to read an empty count. `places=true` lists every use."
  - type: apply-migrate-deprecated
    description: "Rewrite call/import sites — fill `{{row.name}}` with the row's `name`, REPLACEMENT with the new identifier."
    command: codemap apply migrate-deprecated --params symbol={{row.name}},replacement=REPLACEMENT --dry-run
---

What is deprecated, how much it is still used, and where.

One row per `@deprecated` declaration, most used first: `uses`, `files`, `first_use` and `defined_in` (both `path:line`), `signature` and `doc_comment`. A use is any mention that leads to the declaration: a call, a component in JSX, a type, a constant. Uses in the declaring file count. Imports, exports, closing JSX tags and the declaration's mentions of itself don't.

`reason` says how to read `uses`:

| `reason`            | `uses` | Meaning                                                                                                                                                                                              |
| ------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `used`              | number | Every use that leads to the declaration was counted.                                                                                                                                                 |
| `unused`            | `0`    | No use found.                                                                                                                                                                                        |
| `member`            | empty  | A method, property or namespace member. Their uses aren't followed yet.                                                                                                                              |
| `unfollowed_import` | so far | Uses may be missing: an import of this name leads to no indexed file, or none was found and its file is loaded with `require()`, `import()` or, in a `.svelte`, `.astro` or `.mdx` file, `import *`. |
| `global`            | empty  | No use found, but the declaration is global and some mentions of its name lead nowhere.                                                                                                              |

`places=true` gives one row per use instead: `file_path`, `line_start` and `column_start` point at the use, `used_in` is the function or method around it and `component` the React component around it. Members and unused declarations have no rows there.

In a `.svelte`, `.astro` or `.mdx` file the import counts as the use, because Codemap reads nothing else there. So it does in a `.vue` file with a template in another language, such as Pug. Uses through `require()`, `import()` or a property of an object aren't counted. Overloads count as one function. A tag on an overload signature of a function with a body isn't read, and deprecated enum members, inline parameter types and object literal keys that hold no function aren't listed.

```bash
codemap deprecated
codemap query --recipe deprecated-symbols --params places=true --format json
```

Pair with [`migrate-deprecated`](./migrate-deprecated.md) for writes; `actions[].command` is the apply hint (fill `{{row.name}}` from the row, and choose `REPLACEMENT`).
