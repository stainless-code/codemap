---
anchor: global
category: Duplication, size & code shape
params:
  - name: min_score
    type: number
    required: false
    default: 15
    description: Minimum cognitive complexity score (default 15 matches Sonar rule threshold)
  - name: min_nesting
    type: number
    required: false
    default: 0
    description: Minimum nesting depth (default 0)
  - name: row_limit
    type: number
    required: false
    default: 50
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: inspect-cognitive-complexity
    auto_fixable: false
    description: "Function-shaped symbols restricted by `min_score` and `min_nesting`, ranked by cognitive complexity, then complexity."
---

Function-shaped symbols ordered by cognitive score, highest first, restricted by `min_score` and `min_nesting`, up to `row_limit` (default 50).

Functions with **cognitive complexity** ≥ `min_score` (default **15**, Sonar rule threshold) and `nesting_depth` ≥ `min_nesting` (default **0**). Covers functions, named arrow/const functions, and class and object methods. Class fields such as `onClick = () => {}` have no score.

```bash
codemap query --recipe functions-by-cognitive-complexity
codemap query --recipe functions-by-cognitive-complexity --params min_score=20
codemap query --recipe functions-by-cognitive-complexity --params min_score=0,min_nesting=4
```

The last one lists functions nested 4 levels or deeper, whatever their score, up to `row_limit` (default 50).

## Cognitive complexity

The score follows the rules of Sonar's cognitive complexity:

- `if`, `? :`, `switch`, a loop and `catch` add 1, plus 1 for each of these around them.
- `else if`, `else`, and a `break` or `continue` with a label add 1.
- A run of the same `&&` or `||` adds 1. `??` adds nothing.

Two Sonar rules aren't applied: a function inside another one isn't added to the outer function, and recursion isn't counted. A callback without a name has no score of its own.

`eslint-plugin-sonarjs` also leaves out `||`, and `&&` in JSX such as `{open && <Menu />}`, so its score can be lower.

## Nesting depth

The deepest level of `if`, loops, `? :` and `catch` inside each other. An `else if` chain is one level. `switch` adds no level.
