---
"@stainless-code/codemap": patch
---

`nesting_depth` and `cognitive_complexity` now match the code, so their values change.

- An `else if` adds no nesting level. A flat chain of them has a depth of 1.
- `cognitive_complexity` follows Sonar's rules: a `switch` counts once instead of once per `case`, a run of the same `&&` or `||` counts once, `??` doesn't count, and `else` and a labelled `break` or `continue` add 1. A function inside another one still has its own score, and recursion isn't counted.

Two recipes became parameters of other recipes. The old ids are unknown now.

- Instead of `deeply-nested-functions`, run `high-cognitive-complexity --params min_score=0,min_nesting=4`.
- Instead of `high-complexity-untested`, run `high-crap-score --params min_crap=0,min_complexity=10,max_coverage=50`. Without `ingest-coverage` it now uses estimated coverage instead of counting every function as untested.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
