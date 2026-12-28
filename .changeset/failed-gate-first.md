---
"@stainless-code/codemap": minor
---

**A failed gate is the first thing in the pull request comment.** Its count, its limit and the `message` from your config come right after the status, then the rows. Notes about changed gates and the gates that pass follow after it. The same goes for `codemap gate --format markdown`.

- An import cycle is one line with its path, `a.ts -> b.ts -> c.ts -> a.ts`, instead of one line with a file for each file in it.
- `codemap gate --json` has the `message` of each gate that has one.
