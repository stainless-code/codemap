---
"@stainless-code/codemap": patch
---

**A JSON or config file with one very long string no longer stops the index.** From about 9 MB on, Node ended with "Maximum call stack size exceeded", and Bun missed the names of packages behind such a string.

A list of more than about 120,000 values inside a `catch` block no longer leaves its file without symbols.
