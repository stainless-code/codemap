---
anchor: global
category: Code shape
identity:
  - file_path
  - function
  - awaited_expression
params: []
actions:
  - type: navigate-to-await-in-loop
    description: "A loop runs this `await` again on every pass, one after the other."
---

Await sites inside loops when investigating sequential asynchronous work.

`await` expressions that a loop of the same function repeats. Not listed: an `await` in a callback or other function declared inside the loop, and one that runs only once, as in `for (const x of await list())` or `for (let i = await start(); …)`. `for await (…)` itself isn't listed.

`function` is the named function around the `await`, also from inside a callback without a name; empty at the top of a file. `awaited_expression` is its first line.

```bash
codemap query --recipe find-await-in-loop
```
