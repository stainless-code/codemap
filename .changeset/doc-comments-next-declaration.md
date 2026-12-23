---
"@stainless-code/codemap": patch
---

A doc comment now counts only for the declaration right after it. In code without semicolons it also counted for the declarations that followed, and parameters took the comment of their function, so `deprecated-symbols` and `visibility-tags` listed names that were not tagged. A function with overloads now keeps the comment above its first signature. To correct an existing index, run `codemap --full` once.
