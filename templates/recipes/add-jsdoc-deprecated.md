---
anchor: symbol
category: Apply / migrate
identity:
  - file_path
  - name
params:
  - name: name
    type: string
    required: true
    description: Symbol name (function) to mark deprecated.
  - name: replacement
    type: string
    required: true
    description: Suggested replacement named in the JSDoc line.
  - name: in_file
    type: string
    required: false
    description: Optional file_path prefix filter.
actions:
  - type: add-jsdoc-deprecated
    auto_fixable: false
    description: Insert a @deprecated JSDoc line above a function declaration.
    command: codemap apply add-jsdoc-deprecated --params name={{name}},replacement={{replacement}},in_file={{in_file}} --dry-run --force
---

Deprecation comment edit rows when marking a function declaration as deprecated.

Each row carries the symbol `name` and `file_path`, which identify the finding across line moves. Prepends a one-line `@deprecated` JSDoc comment above the declaration line for top-level `function`, `async function`, `export function`, `export default function`, `declare function`, and generator declarations (`function*`, `function *name`, `export async function * name`). The recipe reads the indexed position only; the shared query boundary fills `before_pattern` from the current file on disk (only for an indexed path). In a query, a changed or missing file omits the row; in apply, it reports the `file content changed since rows were computed` or `file missing` conflict. The inserted line uses the file's CRLF or LF ending and stays after a leading UTF-8 BOM. Arrow functions, `const`/`let` function expressions, lines where another statement precedes the function declaration (for example `export const x = 1; function f() {}`), and a `replacement` containing `*/` or a line break are left out (no row).

Pair with `rename-preview` when renaming the symbol body.
