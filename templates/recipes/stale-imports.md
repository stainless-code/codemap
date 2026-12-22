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
    description: Remove unused import specifiers (whole line or one name from a multi-specifier line).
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

- **Exact line edits** — the recipe emits indexed positions (line, specifier columns); the shared query boundary reads the current source file on disk to fill `before_pattern` and `after_pattern` (the line with the unused name removed, or `""` when the whole import line is unused). Quotes, spacing, `import type`, aliases (`foo as bar`, `type Foo`), and `default, { named }` imports match the source as written. A changed or missing file drops the row.
- **Sole unused name / all names unused** — a line with one unused specifier and one line whose specifiers are all unused delete the whole import line (one row per import).
- **Mixed default + named** — an unused default beside kept named bindings removes the default and its comma; an unused named binding beside a kept default removes the named binding (and its braces when it is the only named binding).
- **Left out (no row):** multi-line import statements, imports with more than one unused name mixed with kept names, and imports that also have a namespace or side-effect specifier. Apply those by hand.

`include_type_only=true` adds `import type` statements and `type` specifiers; default is off.

## Detection (conservative)

- `sib_count` / `rn` use **all** specifiers on `import_id`, not only unused rows (so a lone dead name on a multi-import line gets `, name` not a whole-line delete).
- No `"references"` row in the same file with `name = local_name` on a line other than the import line.
- Excludes specifiers whose `local_name` appears in `exports` on the same file (re-export surface).
- Skips `side-effect` and `namespace` kinds.

## False positives (review required)

- Value used only via `import()` dynamic load, globals, or stringly dispatch — not in the references table.
- Specifier kept for side effects on the imported module (prefer `find-side-effect-imports`).
- Type-only imports omitted by default; enable `include_type_only=true` when auditing types.

`auto_fixable: false` — always preview with `--format diff-json` or `--dry-run` before `--force`.
