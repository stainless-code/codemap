---
anchor: symbol
category: Apply / migrate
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
    description: Insert a @deprecated JSDoc line above an export function definition.
    command: codemap apply add-jsdoc-deprecated --params name={{name}},replacement={{replacement}},in_file={{in_file}} --dry-run --force
---

Deprecation comment edit rows when marking a function declaration as deprecated.

Prepends a one-line `@deprecated` JSDoc comment above the declaration line for top-level `function`, `async function`, `export function`, `export default function`, `declare function`, and generator declarations. The recipe reads the indexed position only; the shared query boundary fills `before_pattern` from the current file on disk, and omits the row if the file changed or is missing. Arrow functions, `const`/`let` function expressions, and lines it cannot identify as a function declaration are left out (no row).

Pair with `rename-preview` when renaming the symbol body.
