---
"@stainless-code/codemap": minor
---

Resolved dynamic `import()` now creates a `dependencies` edge, so `affected`, `impact --via dependencies`, `fan-in` / `fan-out`, cycle detection and boundary rules follow lazy imports. Edges are distinguishable via the new `dependencies.kind` column (`static` / `dynamic`); static edges win when a pair is both statically and dynamically imported. Schema version bumps to 41 (existing indexes rebuild on next run) because the column cannot land through `CREATE TABLE IF NOT EXISTS`. The `fan-in` / `fan-out` docs now state exactly what the table aggregates.
