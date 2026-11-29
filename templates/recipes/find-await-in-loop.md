---
anchor: global
category: Smells & quality
params: []
actions:
  - type: navigate-to-await-in-loop
    description: Await sites inside loop bodies — Tier 5 behavioral substrate.
---

Await sites inside loops when investigating sequential asynchronous work.

`AwaitExpression` sites inside loop bodies (Tier 5).

```bash
codemap query --recipe find-await-in-loop
```
