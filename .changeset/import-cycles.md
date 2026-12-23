---
"@stainless-code/codemap": minor
---

`circular-imports` lists the cycles that exist at run time and shows how to follow them. Type-only imports and re-exports no longer count: typescript-eslint goes from 230 files to 6, excalidraw from 306 to 15. `--params include_type_only=true` brings them back.

- Every row has a `path`, the shortest way from the file back to itself: `a.ts -> b.ts -lazy-> a.ts`. The arrow marks lazy imports (`import()`) and type-only imports.
- `kind` is `static`, or `lazy` when the cycle needs an `import()`, or `type`. Static cycles come first.
- A gate with `scope: "introduced"` now counts files that were in no cycle before, however the cycles are grouped.
- In your own SQL, `module_cycles` has the new columns `kind` and `path`. It still holds type-only cycles; `WHERE kind <> 'type'` leaves them out. `exports` has a new column `is_type_only`.

The pages of `boundary-violations` and `high-crap-score` said that type-only imports don't count there. They do, and the pages now say so.

An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
