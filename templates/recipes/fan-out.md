---
actions:
  - type: review-coupling
    description: "High fan-out usually means orchestrator role; consider extracting helpers or splitting responsibilities."
---

Files ranked by dependency count when looking for modules with broad coordination duties.

Files at the top of this list act as orchestrators — they depend on many other files (the `dependencies` table aggregates static imports, dynamic imports, and resolved module-graph edges). High fan-out usually means coordination logic that's a candidate for refactoring (extracting helpers, splitting responsibilities). Pair with `fan-in` to see hubs that are both depended-on AND depend-on-many.
