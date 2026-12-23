---
"@stainless-code/codemap": minor
---

Calls inside a method of an object now belong to that method, not to the function around the object or to `<module>`. In `create() { return { Rule(node) { helper(node) } } }`, `impact helper` names `Rule`, and `trace --from Rule --to helper` finds the path. This also applies to `{ setup: () => {} }`, getters and setters, class fields such as `onClick = () => {}`, `exports.a = function () {}` and `Foo.prototype.bar = function () {}`. A name that is only known at run time (`{ [key]() {} }`) stays with the function around it.

- `impact` and `trace` go on from a method to the function that creates its object. These steps are marked `created_by` or `creates`, and each counts as one step of `--depth`.
- `show`, `snippet` and the recipes for complexity, size and duplicates now know these methods too, so they can list more than before.
- In your own SQL, `calls` has rows with `provenance = 'creates'`, which are not calls. A filter on `provenance = 'ast'` leaves them out.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
