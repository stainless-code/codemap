---
anchor: global
category: Duplication, size & code shape
params: []
actions:
  - type: navigate-to-await-in-loop
    description: Await sites that a loop repeats — Tier 5 behavioral substrate.
---

Await sites inside loops when investigating sequential asynchronous work.

`await` expressions that a loop of the same function repeats (Tier 5). Not listed: an `await` in a callback or other function declared inside the loop, and one that runs only once, as in `for (const x of await list())` or `for (let i = await start(); …)`. `for await (…)` itself isn't listed.

```bash
codemap query --recipe find-await-in-loop
```
