---
anchor: global
category: Symbol & reference lookup
actions:
  - type: audit-markers
    description: "Counts by marker kind — pair with per-file queries or [`markers-by-kind`](./markers-by-kind.sql) filters."
  - type: apply-replace-marker-kind
    description: "Bulk rewrite one marker kind to another — fill `{{row.kind}}` with the row's `kind`, TO_KIND with the new one (e.g. TODO → FIXME)."
    command: codemap apply replace-marker-kind --params from_kind={{row.kind}},to_kind=TO_KIND --dry-run
---

Marker counts grouped by kind when sizing a TODO or FIXME cleanup.

Marker counts by kind (TODO, FIXME, …). For disk apply after scoping kinds, use [`replace-marker-kind`](./replace-marker-kind.md).
