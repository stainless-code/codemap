---
"@stainless-code/codemap": minor
---

`rename-preview` now separates optional member access from an optional call. `L?.fn()`, `L.fn?.()` and `L?.fn?.()` rename the member, and `L .fn?.()` no longer stops the whole rename with `line content drifted`. That spelling and `L!.fn?.()` are not renamed; change them by hand. `codemap apply` refuses a row whose `column_start` is present but not a non-negative integer with an `invalid column_start` conflict instead of editing the leftmost occurrence. Existing indexes rebuild once on upgrade.
