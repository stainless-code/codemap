---
"@stainless-code/codemap": patch
---

Index very large repositories without running out of memory. Resolving references used to load all of them at once, which ended in `JavaScript heap out of memory` on projects with millions of references. They are now handled 50,000 at a time, with the same result and speed.
