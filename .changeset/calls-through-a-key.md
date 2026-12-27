---
"@stainless-code/codemap": minor
---

**`impact` sees calls through a key.** `store["save"]()` had no row in the index, so the list for `save` was called `exhausted` without it.

- **`x["save"]` is read like `x.save`** everywhere: `impact`, `trace`, `find-call-sites`, `find-references` and your own SQL on `calls` and `references`. A write such as `x["save"] = fn` counts as a write. `exported-functions-without-callers` no longer lists a function that is only called as `lib["save"]()`, and a `banned-call` rule for `console.log` also finds `console["log"]()`.
- **A constant as the key** (`const key = "save"; store[key]()`) leads to the function when the class of the object is known.
- **A key that is only known at run time** (`for (const key of keys) store[key]()`) is a place in `possible_calls` for the functions of that object. The row in `calls` has the name `store[key]` and `callee_resolution_kind` `key`.
- **`import(name)` with a computed name:** when such a file calls the name of an exported function, `possible_calls` has the line.
- **`rename` also lists ``lib[`save`]`` and `lib[key]`** under the uses that it didn't rename. It never changes a string.
- `not_checked.passed_on` has one entry for a name, also when two definitions share it.

Compared with the TypeScript compiler, 37 of 40 callers through a key in nest are found, none before, and the other 3 are in `possible_calls`. The index is rebuilt once and up to 0.24 % larger.
