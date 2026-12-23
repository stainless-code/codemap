---
anchor: global
category: Graphs & types
actions:
  - type: review-coupling
    description: "High fan-out usually means orchestrator role; consider extracting helpers or splitting responsibilities."
---

Files ranked by dependency count when looking for modules with broad coordination duties.

`sample_targets` names the first five files, by path.

Files at the top of this list act as orchestrators — they depend on many other files (the `dependencies` table aggregates static imports, `export … from` barrel re-exports, and resolved dynamic `import()` edges, with provenance in `dependencies.kind`). High fan-out usually means coordination logic that's a candidate for refactoring (extracting helpers, splitting responsibilities). Pair with `fan-in` to see hubs that are both depended-on AND depend-on-many.
