---
"@stainless-code/codemap": patch
---

Methods of a class expression (`const A = class { save() {} }`) are now symbols, named after the variable that holds the class, so calls in them are told apart. A method with a quoted name (`"a.b"() {}`) is a symbol too, and `[key]() {}` is no longer listed as `key`. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
