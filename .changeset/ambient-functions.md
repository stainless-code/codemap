---
"@stainless-code/codemap": patch
---

`declare function` at the top level of a file now has a symbol, with its parameters and export flags, so `codemap show` finds it and calls link to it. Overloads without an implementation share one symbol, at the first signature. A function inside `declare global` now has a signature that starts with `global`. Functions without a body no longer appear in `untested-and-dead`, `coverage-confirmed-dead`, `worst-covered-exports` or `text-in-deprecated-functions`, and `refactor-risk-ranking` does not count them as exports.
