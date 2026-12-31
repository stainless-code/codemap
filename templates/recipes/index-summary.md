---
anchor: global
category: Index / ops
---

Table sizes and how many calls have a known target, when checking an index before trusting its answers.

- `imports`: import statements. `dependencies`: pairs of files of which one imports the other, so without libraries and without repetition.
- `calls`: one caller calling one name counts once, however often it calls.
- `calls_with_target`: calls that lead to a definition in the index.
- `calls_unresolved`: calls codemap couldn't resolve, mostly methods called on a value.

The rest are calls of built-ins, of libraries and test frameworks, and of other imports with no definition in the index.
