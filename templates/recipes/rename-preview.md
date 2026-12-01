---
anchor: global
category: Apply / migrate
params:
  - name: old
    type: string
    required: true
    description: The symbol name being renamed.
  - name: new
    type: string
    required: true
    description: The new symbol name.
  - name: kind
    type: string
    required: false
    description: Optional symbols.kind filter.
  - name: in_file
    type: string
    required: false
    description: Optional file_path prefix that narrows OUTPUT rows. Definition rows are kept when the defining file is under the prefix; import rows are kept when the importing file is under the prefix. The target symbol may live outside the prefix.
  - name: include_tests
    type: boolean
    required: false
    default: true
    description: Include test / spec files in the preview.
  - name: include_re_exports
    type: boolean
    required: false
    default: true
    description: When false, omit single-hop re_export_chains rows from the preview.
  - name: define_in
    type: string
    required: false
    description: When set, anchor `target_symbols` to the definition file (exact `symbols.file_path`). `call_rows` require binding resolution to that symbol — homonym-safe. Distinct from `in_file` (output row prefix only).
actions:
  - type: apply-rename
    auto_fixable: true
    description: Apply rename hunks via codemap apply after reviewing the diff preview.
    command: codemap apply rename-preview --params old={{old}},new={{new}},define_in={{define_in}} --yes
---

Symbol rename edit rows across definitions and consumers when reviewing a rename before applying it.

Read-only diff preview for symbol renames (definitions, imports, alias specifiers, call sites, binding references, namespace members, barrel consumers, optional re-exports).

```bash
codemap query --recipe rename-preview \
  --params old=usePermissions,new=useAccess,kind=function \
  --format diff
```

## What v1 covers

- Definition lines from `symbols`.
- Named import specifiers from `import_specifiers` when `imports.resolved_path` points at the target symbol file — including aliased ones (`import { fn as g }`): the `imported_column` token is renamed, so `fn` → `newName` and every `g` use stays byte-identical.
- AST call sites from `calls` where `callee_name` matches (`provenance` ast-only).
- Single-hop barrel re-export lines via `re_export_chains` when `include_re_exports` is true (default).
- Barrel **consumer** import specifiers (`barrel_import_rows`) when `resolved_path` is the barrel file and `re_export_chains` links the specifier to the target symbol.
- Namespace-member usages (`namespace_member_rows`): `import * as L from "./lib"; L.fn()` renames to `L.newName`. The row is emitted as the qualified pattern `L.fn` so a homonym reached through a different receiver on the same line keeps its name, and it resolves through `re_export_chains` too, so `import * as L from "./barrel"; L.fn()` (star barrel) works.
- Binding-resolved identifier sites (`reference_rows`) from `bindings` × `references`, excluding definition spans, AST call lines already in other CTEs, and import-specifier lines.
- JSX opening tags from `jsx_elements` (`jsx_element_rows`) when no `references.kind='jsx'` row exists on that line (member/namespaced tags like `UI.Panel`).
- JSX closing tags on `line_end` (`jsx_closing_rows`) when no binding-resolved `jsx` reference exists on that line.

Rows are column-addressed: each carries `column_start` (0-based) when the source table knows the token — `symbols.name_column_start` for definitions, `calls.column_start` for call sites, `references.column_start` for binding references and namespace members, `import_specifiers.imported_column` / `column_start` for import specifiers — and `NULL` for the pattern-shaped rows (`re_export`, `barrel_import_specifier`, JSX), where `apply` takes the leftmost occurrence no other row on that line already owns. A `column_start` is a hint: if the line no longer holds the pattern at that column, `apply` falls back to the scan instead of failing, and the pattern on disk remains authoritative.

Several rows may land on one line (`fn(fn(x))` emits a call row and a reference row; an import specifier can share a line with a call). `apply` rewrites the line right-to-left across the claimed columns, so every addressed occurrence changes — see [`architecture.md` § Apply wiring](../../docs/architecture.md#apply-wiring).

## What v1 does not cover

- String literals, comments, dynamic dispatch (`obj[name]`), template-literal property access.
- JSX attribute renames (use `migrate-jsx-prop`).
- Default-import binding shapes beyond direct named specifiers.
- Multi-hop barrel chains beyond `re_export_chains` materialisation.
- Namespace re-export names (`export * as ns from "./lib"`): `ns` is a local name in the barrel, and `ns.fn()` consumers are not reached — rename the member at the definition instead.
- A namespace receiver split from its member by a newline (`L` on one line, `.fn()` on the next) — the qualified pattern cannot be matched, so the site is skipped rather than edited.
- `before_pattern` occurrences beyond the rows on the line: one row edits one occurrence. Two rows that resolve to the same span abort the run with `duplicate edit on same line`.

Use `rg oldName` for literals/comments. Pair with `find-symbol-references` for audit-only views of binding sites.

**Homonyms:** pass `define_in=src/path/to/definition.ts` (same anchor as `find-symbol-references` definition `file_path`) so only that symbol's definitions, imports, binding-resolved call sites, binding-resolved JSX tags and namespace members appear — bare `old`/`new` still unions every homonym in the index. Namespace-member rows are anchored on the module the namespace import resolves to, so `import * as L from "./other"; L.fn()` stays out of a rename scoped to the file that defines the other `fn`.
