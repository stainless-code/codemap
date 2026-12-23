---
anchor: symbol
category: Symbol & reference lookup
params:
  - name: name
    type: string
    required: true
    description: Exact symbol name to locate (case-sensitive; use `find-symbol-by-kind` for `LIKE`-pattern matches).
actions:
  - type: navigate-to-definitions
    description: "Each row carries `file_path:name_line:name_column_start` for IDE / agent jump-to-definition. Column range covers the name token only (per R.6) — drop-in candidate for rename diffs."
  - type: apply-rename-preview
    description: "App-wide rename diff — uses query param `name` as `old`; replace NEW with the new identifier before apply."
    command: codemap apply rename-preview --params old={{name}},new=NEW --dry-run
---

Definition positions when locating declarations of a named symbol.

Locate every definition of a named symbol with column-precise positions. **Fast tier** — `WHERE name = ?` equality (same as `codemap show <name>` / lone `show --query 'name:Token'` without wildcards). For substring discovery use `find-symbol-by-kind` or `show --query 'name:%pat%'`. Foundation for `rename-preview`'s definition-row CTE (Tier 6 will extend to call sites + re-export aliases via [`find-call-sites`](./find-call-sites.md) + [`find-export-sites`](./find-export-sites.md)).

```bash
codemap query --recipe find-symbol-definitions --params name=usePermissions
```

`name_column_start` / `name_column_end` are byte offsets within `name_line` (0-indexed; end is one-past-last per R.6). `name_line` is the line of the name: with a decorator above, it is below `line_start`.
