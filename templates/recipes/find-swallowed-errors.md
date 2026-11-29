---
anchor: global
category: Smells & quality
params: []
actions:
  - type: navigate-to-swallowed-errors
    description: Catch blocks that only log to console.* without rethrowing.
---

Catch blocks that only log when investigating potentially swallowed failures.

Try/catch blocks whose catch body only logs to `console.*` (Tier 5 heuristic).

```bash
codemap query --recipe find-swallowed-errors
```
