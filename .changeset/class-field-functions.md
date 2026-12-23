---
"@stainless-code/codemap": patch
---

A function in a class field (`save = async () => {}`) is now a `method`, not a `property`: it has parameters, `async`, return type, complexity and nesting, so the complexity and size recipes list it. `rename` still refuses class members, and now calls such a field a method. Fields that hold no function don't change. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
