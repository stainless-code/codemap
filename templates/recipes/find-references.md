---
anchor: symbol
category: Symbol & reference lookup
params:
  - name: name
    type: string
    required: true
    description: Exact identifier name to find (`extractFileData`, `useState`, `MyComponent` — case-sensitive).
  - name: writes_only
    type: boolean
    required: false
    default: false
    description: When true, list only the writes (`is_write=1`).
actions:
  - type: navigate-to-reference
    description: "Each row is a single identifier USE — value, type, or JSX. `file_path:line_start:column_start` is column-precise per R.11 (identifier token, not the surrounding expression). `is_write=1` flags writes, also of a property: assignments, declarations with a value, loop variables, `++` and `delete` (R.13). JOIN to `scopes` gives enclosing function/class for rename impact assessment."
---

Identifier uses with scope and write flags when surveying occurrences by name.

Every identifier USE matching `name` — across the entire indexed codebase — with column-precise position, write flag, and enclosing scope. The substrate behind app-wide rename, dead-symbol detection, and "where is X used?" agent queries.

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

`is_write` semantics per R.13:

| Source pattern                                   | Rows for `x`               |
| ------------------------------------------------ | -------------------------- |
| `x`, `o.x`, `o.x.y = 1` (read)                   | 1× `is_write=0`            |
| `x = 1`, `o.x = 1` (simple assignment)           | 1× `is_write=1` only       |
| `[x] = list`, `({ a: o.x } = p)` (destructuring) | 1× `is_write=1` only       |
| `for (const x of list)`, `for (o.x in p)` (loop) | 1× `is_write=1` only       |
| `const x = 1` (init)                             | 1× `is_write=1` only       |
| `x += 1`, `o.x ??= 1` (compound)                 | 2× — `is_write=0` and `=1` |
| `x++`, `o.x++`, `delete x`, `delete o.x`         | 2× — `is_write=0` and `=1` |
| `function f(x = 1)` (parameter with a default)   | 2× — `is_write=0` and `=1` |

Not listed: `o["x"]`, private `#x`, the keys of an object literal (`{ x: 1 }`) and class fields.

For app-wide rename: every row's `(file_path, line_start, column_start, column_end)` is a TextEdit-ready coordinate. Pair with `find-symbol-definitions` to anchor the rename.

This recipe is name-keyed — same-name refs in different scopes / from different imports all match. For bindings-precise resolution (refs that actually point at a specific symbol definition), use `find-symbol-references`.
