---
anchor: global
category: Index / ops
---

Table sizes and how many calls have a known target, when checking an index before trusting its answers.

- `calls`: call rows. A function that calls one name several times in the same block counts once.
- `calls_with_target`: calls that lead to a definition in the index.
- `calls_unresolved`: calls codemap couldn't resolve, mostly methods called on a value.

The rest are calls of built-ins, and of imports with no definition in the index, such as packages.
