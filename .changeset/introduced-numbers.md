---
"@stainless-code/codemap": patch
---

An `introduced` gate no longer reports a function or file that was over the limit before, when only its number changed. Before, a function that got simpler, from 65 to 62, counted as introduced.

This applies to the recipes that measure something: `churn-complexity`, `exports-by-coverage`, `fan-in`, `fan-out`, `files-by-coverage`, `files-largest`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score`. Their rows are now told apart by the file or function they are about, instead of by all columns. For functions that is the file, the name and the class or function around it, which the new column `parent_name` of `churn-complexity`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score` shows. Functions with the same name in the same place are told apart by count.

- A function that was over the limit and gets worse isn't introduced either. `codemap query --recipe <id> --position --base <ref>` shows the number next to that of the base.
- **The `signal_id` and `row_key` of these recipes change once.** From now on they stay the same when the number changes. Make a saved decision surface again before you compare it with new ids.
- `query --baseline` uses the same rule, for every recipe with an `identity:` or `measure:` block. So `circular-imports` no longer lists a file again because its cycle has another path. Saved baselines keep working.
- Project recipes with a `measure:` block and without `identity:` use the `path` and `name` columns of `measure:`. Add `identity:` when the recipe lists several things under one path and name.
- An `introduced` gate that needs coverage or Git history can't run any more, and says why. Before, it compared with a base without any data and reported every row. Use `scope: "changed"` or `"all"`. Recipes that only add coverage to their rows, such as `fan-in`, work as before.
