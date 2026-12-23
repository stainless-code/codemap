---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: flag-caller
    description: "Warn before suggesting changes that depend on this symbol; row `evidence_json` lists up to three AST caller hops (see `reason`)."
  - type: apply-migrate-deprecated
    description: "Rewrite call/import sites — fill `{{row.name}}` with the row's `name`, REPLACEMENT with the new identifier."
    command: codemap apply migrate-deprecated --params symbol={{row.name}},replacement=REPLACEMENT --dry-run
  - type: apply-deprecated-usages
    description: "Rewrite the @deprecated JSDoc line — fill `{{row.name}}` with the row's `name`, MESSAGE with the deprecation text."
    command: codemap apply deprecated-usages --params symbol={{row.name}},replacement_message=MESSAGE --dry-run
  - type: apply-add-jsdoc-deprecated
    description: "Insert @deprecated JSDoc when the symbol is not yet tagged — fill `{{row.name}}` with the row's `name`, REPLACEMENT with the new identifier."
    command: codemap apply add-jsdoc-deprecated --params name={{row.name}},replacement=REPLACEMENT --dry-run --force
---

Symbols marked deprecated with caller evidence when assessing migration scope.

Symbols whose JSDoc contains @deprecated (caller-warning candidates). Rows include **`reason`** (`has_callers` \| `no_callers`) and **`evidence_json`** (up to three AST caller hops from `calls`; appends `{"truncated":true}` when more callers exist) so agents can gauge blast radius without a separate `find-call-sites` round-trip.

**Name-only caller match** (same as `untested-and-dead`): `callee_name = s.name` without `file_path` — homonyms like `now()` may list callers of other symbols named `now`. Narrow with `file_path` in ad-hoc SQL when needed.

```bash
codemap query --recipe deprecated-symbols --format json
```

Useful for agents to flag callers of soon-to-be-removed APIs before suggesting changes. Pair with [`migrate-deprecated`](./migrate-deprecated.md) and [`deprecated-usages`](./deprecated-usages.md) for writes; `actions[].command` is the apply hint (fill `{{row.name}}` from the row, and choose `REPLACEMENT` / `MESSAGE`).
