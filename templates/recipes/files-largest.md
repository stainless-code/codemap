---
anchor: global
category: Smells & quality
actions:
  - type: split-file
    description: "Files this large are typical refactor candidates. Look for cohesive sub-modules to extract."
---

Files ranked by line count when looking for large modules to split.

Files this large are typical refactor candidates. Look for cohesive sub-modules to extract — each split should reduce coupling, not just shuffle lines.
