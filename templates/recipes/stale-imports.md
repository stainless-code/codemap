---
anchor: file
plan_prefix: in_file
category: CI / dead code / boundaries
params:
  - name: in_file
    type: string
    required: false
    description: Optional file_path prefix filter.
  - name: include_type_only
    type: boolean
    required: false
    default: false
    description: When true, include unused `import type { … }` specifiers.
actions:
  - type: remove-stale-import
    auto_fixable: false
    description: Remove every unused import specifier on an import line, or the line itself when all are unused.
    command: codemap apply stale-imports --params in_file={{in_file}},include_type_only={{include_type_only}} --dry-run --force
---

Unused import specifier edit rows when reviewing dead import candidates for removal.

Diff-shape rows for **unused import specifiers** — structural dead-import candidates from `import_specifiers` × `"references"`, not a formatter.

```bash
codemap query --recipe stale-imports --format diff-json
codemap query --recipe stale-imports --params in_file=src/bench --format diff-json
codemap apply stale-imports --dry-run
codemap apply stale-imports --params in_file=src/bench --dry-run --force
codemap apply stale-imports --params in_file=src/bench,include_type_only=true --dry-run --force
```

## Apply scope

- **Exact line edits** — the recipe emits indexed positions (line, specifier columns); the shared query boundary reads the current source file on disk, but only when the path is in the index, to fill `before_pattern` and `after_pattern`. Quotes, spacing, `import type`, aliases (`foo as bar`), `type Foo` inside braces, and `default, { named }` imports match the source as written. In a query, a changed or missing file omits the row; in apply, it reaches the apply engine as the `file content changed since rows were computed` or `file missing` conflict.
- **One row per import line** — every unused name on that line is removed in the same `after_pattern` (for example `import { used, a, b }` becomes `import { used }`).
- **All names unused** — when every specifier on the line is unused and the import statement is alone on its line, `after_pattern` is `""` and the line's content is deleted. Mixed default + named imports drop the default and its comma, or the named braces when no named binding remains.
- **Left out (no row):** multi-line import statements, imports with a namespace or side-effect companion, two statements on one line, lines with comments or non-whitespace beside the import statement, and imports that the index cannot identify as a single-line static import. Apply those by hand.

`include_type_only=true` adds `import type` statements and `type` specifiers; default is off.

## Detection (conservative)

- Eligible rows are single-line static `import` declarations whose specifiers are all `named` or `default` (no namespace or side-effect companion).
- A specifier is unused when no `"references"` row in the same file has `name = local_name` on a line other than the import line, and no `exports` row on the same file has that `local_name`.
- With `include_type_only=false` (the default), `import type` declarations and `type` specifiers are not reported.

## False positives (review required)

- Value used only via `import()` dynamic load, globals, or stringly dispatch — not in the references table.
- Specifier kept for side effects on the imported module (prefer `find-side-effect-imports`).
- Type-only imports omitted by default; enable `include_type_only=true` when auditing types.

`auto_fixable: false` — always preview with `--format diff-json` or `--dry-run` before `--force`.
