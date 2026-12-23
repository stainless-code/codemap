---
"@stainless-code/codemap": patch
---

Writes to a property now count as writes: `this.ready = true`, `ref.value++`, `delete o.x`, `({ a: this.x } = o)`. In `a.b.c = 1`, only `c` is written. The variable of `for (const x of list)` and `for (const x in o)` is now in the index as a write, too.

`find-references` has a new parameter `writes_only=true` that lists only the writes. It replaces the recipe `find-write-sites`, which is gone.

In your own SQL on `references`, a property that is only assigned now has `is_write = 1` instead of `0`.
