---
anchor: symbol
category: Symbol & reference lookup
params:
  - name: name
    type: string
    required: true
    description: The exact name, upper and lower case count (`extractFileData`, `useState`, `MyComponent`).
  - name: writes_only
    type: boolean
    required: false
    default: false
    description: When true, list only the writes (`is_write=1`).
actions:
  - type: navigate-to-reference
    description: "One use of the name, as a value, type or JSX tag; `file_path`, `line_start` and `column_start` point at the name itself. `is_write` = 1: this use writes, also to a property (an assignment, a declaration with a value, a loop variable, `++`, `delete`). The table `scopes` has the function or class around it."
---

Identifier uses with scope and write flags when surveying occurrences by name.

Every identifier USE matching `name` — across the entire indexed codebase — with column-precise position, write flag, and enclosing scope. The substrate behind app-wide rename and "where is X used?" queries.

```bash
codemap query --recipe find-references --params name=extractFileData
codemap query --recipe find-references --params name=useState
codemap query --recipe find-references --params name=MyComponent
```

Filter by `kind` to narrow to value / type / JSX refs:

```sql
SELECT * FROM "references"
WHERE name = 'MyComponent' AND kind = 'jsx';
```

List only the writes, of variables and of properties, with `writes_only`:

```bash
codemap query --recipe find-references --params name=count,writes_only=true
```

What `is_write` says:

| Source pattern                                   | Rows for `x`               |
| ------------------------------------------------ | -------------------------- |
| `x`, `o.x`, `o["x"]`, `o.x.y = 1` (read)         | 1× `is_write=0`            |
| `x = 1`, `o.x = 1` (simple assignment)           | 1× `is_write=1` only       |
| `[x] = list`, `({ a: o.x } = p)` (destructuring) | 1× `is_write=1` only       |
| `for (const x of list)`, `for (o.x in p)` (loop) | 1× `is_write=1` only       |
| `const x = 1` (init)                             | 1× `is_write=1` only       |
| `x += 1`, `o.x ??= 1` (compound)                 | 2× — `is_write=0` and `=1` |
| `x++`, `o.x++`, `delete x`, `delete o.x`         | 2× — `is_write=0` and `=1` |
| `function f(x = 1)` (parameter with a default)   | 2× — `is_write=0` and `=1` |

Not listed: `o[key]`, `o[0]`, private `#x`, the keys of an object literal (`{ x: 1 }`) and class fields. Nor are uses in a `.vue`, `.svelte`, `.astro` or `.mdx` file, because Codemap reads only the imports there: a message says in how many lines the name is written, and `codemap search` finds them.

For app-wide rename: every row's `(file_path, line_start, column_start, column_end)` is a TextEdit-ready coordinate. Pair with `codemap show` to anchor the rename.

This recipe is name-keyed — same-name refs in different scopes / from different imports all match. For bindings-precise resolution (refs that actually point at a specific symbol definition), use `find-symbol-references`.
