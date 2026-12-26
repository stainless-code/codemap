---
"@stainless-code/codemap": minor
---

A gate counts all rows of a recipe. Before, it counted only the first ones where the recipe shortens its list, such as the first 50 of `unimported-exports`, and didn't say so. **Counts can go up:** a gate that passed because of the shortened list can fail now. Run `codemap gate` once with the new version, and raise `max` where the new count needs it.

- This goes for all scopes, for both sides of an `introduced` gate, and for the first 50 or 20 groups of `clones` and `duplicates`. You can remove `"row_limit": -1` from your gates. Other parameters, such as `min_lines`, keep their default.
- A `row_limit` or `group_limit` that the gate sets itself stays. When it cuts rows, the answer now says how many there are, in every format. With `--json`, it is in `warnings` on the gate.
- A project recipe with a `row_limit` takes part when it names the value that shows all rows: `no_limit: -1`. Without it, its default counts, and the gate says when that cuts rows.
- **The `signal_id` of recipes with a `row_limit` or `group_limit` changes once.** These two parameters are no longer part of it, so a finding has the same id in a short list, in the whole list and in a gate. Make a saved decision surface again before you compare it with new ids.
