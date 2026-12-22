---
"@stainless-code/codemap": minor
---

`rename-preview` now separates optional member access from an optional call. `L?.fn()`, `L.fn?.()` and `L?.fn?.()` rename the member, while two-column spellings that are not optional member access (`L!.fn?.()`, `L .fn?.()`) get no row and no longer abort the rest of the rename with `line content drifted`. `codemap apply` refuses a row whose `column_start` is present but not a non-negative integer with an `invalid column_start` conflict instead of editing the leftmost occurrence. Existing indexes rebuild once on upgrade.
