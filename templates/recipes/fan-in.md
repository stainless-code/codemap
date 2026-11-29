---
anchor: global
category: Graphs & types
actions:
  - type: review-stability
    description: "High fan-in: changes here ripple through many consumers. Protect with tests before refactoring."
---

Files ranked by dependent count when assessing how widely a change could propagate.

Files at the top are the most depended-on in the codebase (the `dependencies` table aggregates static imports, `export … from` barrel re-exports, and resolved dynamic `import()` edges) — changes here ripple through many consumers. Protect with tests before refactoring; treat as the project's de-facto stable API even if not formally exported.

Provenance is on `dependencies.kind` (`static` / `dynamic`). A static edge wins when a file both imports and dynamically imports the same target. Scope the ranking to sync-only consumers with `WHERE kind = 'static'`.
