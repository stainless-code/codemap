---
"@stainless-code/codemap": patch
---

The `migrate-*` recipes and `replace-marker-kind` now change exactly the name you ask for.

- `migrate-deprecated` changes every use of the symbol, not only the first call in a function, and never a part of a longer name. It handles aliases, `{ now }` and `L.now()`. A file it can't change correctly stays whole.
- `migrate-jsx-prop` no longer turns `data-id` into `data-testId` when you rename `id`.
- `migrate-import-source` changes the module name, not an import with the same name, and works for imports over several lines.
- `replace-marker-kind` only changes comments in JavaScript and TypeScript, not `const TODO = 1`.
- `codemap apply` lists the places that the three `migrate-*` recipes leave alone (`skipped_uses`).
- A file with an attribute like `xlink:href` no longer loses its JSX attributes in the index.
