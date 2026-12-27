---
"@stainless-code/codemap": minor
---

**`codemap search` names the function that is really around a line, also when that function is returned, passed on or exported.** Until now you saw the function around it, or none.

```text
src/a.ts
  outer > inner  2-4
    3: save("hit returned");

Callers: codemap impact <name> --in <file>. Of "a > b" take a: b has no entry in the index.
```

- Of 4,059 hits in vite, 99.8 % now name the right function (97.8 % before), and of 4,515 in mongoose 99.7 % (92.4 % before).
- `--json` has `inner` as `symbol`, and `outer` in `symbol.indexed_as`. In the table `hits`, `symbol_name` is `inner` and `symbol_id` is the row of `outer`.
- `scopes.owner_symbol_name` has the name of such a function. It is still no row in `symbols`, so `impact`, `changes` and the recipes list and count what they did.
- The texts for agents say when to use `search`: when the function around the hit is needed next. For the lines alone, an agent's own search is as good.
