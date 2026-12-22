---
"@stainless-code/codemap": patch
---

`codemap rename` and `codemap apply rename-preview` now say what they can't do, also over MCP and HTTP.

They stop with an error, and change nothing, when:

- the new name is not valid, is a reserved word, or is already used in the same scope, in an edited file or in a barrel
- the old name, the `--define-in` file or the `--kind` does not exist
- the symbol is a class member, a member of a namespace, or a global declaration
- the file with the definition has a syntax error

They list more uses they leave alone in `skipped_uses`: dynamic imports, `require`, mocks, nested namespaces, own packages that do not resolve, `declare module` blocks, types in JSDoc, places outside `--in-file`, and files with a syntax error. `--define-in ./a.ts` now works.
