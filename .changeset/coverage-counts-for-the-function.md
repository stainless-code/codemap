---
"@stainless-code/codemap": patch
---

`ingest-coverage` now gives each covered line to the function or method that contains it. Before, a callback's parameter or a constant inside the function could take it, and the function showed 0 %.

- The `coverage` table has one row per function, plus one `<module>` row per file for the code outside functions. Constants, classes and parameters no longer have rows.
- A function such as `const f = () => {}` that never ran now shows 0 %.
- The JSON result no longer has `skipped.statements_no_symbol`: nothing is skipped any more.

Run `ingest-coverage` again to update existing numbers.
