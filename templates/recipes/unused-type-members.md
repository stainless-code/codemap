---
anchor: global
category: CI / dead code / boundaries
actions:
  - type: review-for-deletion
    auto_fixable: false
    description: "Member of an exported type with no detectable importer. Check usage before deleting."
---

Fields of exported types without a detectable importer. Use this inventory when reviewing a type for deletion.

The owner type is checked against resolved imports by file and exported name, including aliases and resolved named and star re-exports. A resolved namespace import conservatively counts every type exposed by that module, including through resolved barrel chains, even if the consumer never references a particular type.

Use [`unimported-exports`](./unimported-exports.md) to inspect possible barrel and unresolved-import evidence for an owner type. Default exports are excluded. Check usages before deleting a field, including indexed access such as `T['baseUrl']`, `keyof`, mapped types, type spreads, and destructuring. This recipe reports the fields of candidate owner types. To assess individual fields on an imported type, inspect its consumers.

## Tuning axes for project-local overrides

- **Scope to a directory** — add `AND tm.file_path LIKE 'src/lib/%'` to narrow the audit to a single owner / package.
- **Filter to optional fields** — add `AND tm.is_optional = 1` to surface candidates whose absence wouldn't break compilation.
- **Filter to readonly fields** — add `AND tm.is_readonly = 1` to surface immutable contract surface.
- **Exclude conventional public-API types** — add `AND tm.symbol_name NOT LIKE '%Props' AND tm.symbol_name NOT LIKE '%Config'` if your codebase treats those suffixes as deliberate consumer surface.
