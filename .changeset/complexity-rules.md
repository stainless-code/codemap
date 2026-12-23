---
"@stainless-code/codemap": patch
---

`nesting_depth` and `cognitive_complexity` now match the code, so their values change.

- An `else if` adds no nesting level. A flat chain of them has a depth of 1.
- `cognitive_complexity` follows Sonar's rules: a `switch` counts once instead of once per `case`, a run of the same `&&` or `||` counts once, `??` doesn't count, and `else` and a labelled `break` or `continue` add 1. A function inside another one still has its own score, and recursion isn't counted.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
