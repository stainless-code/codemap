---
"@stainless-code/codemap": patch
---

`codemap rename` and `codemap apply rename-preview` now say what they can't do, also over MCP and HTTP.

They stop with an error, and change nothing, when:

- the new name is not valid, is a reserved word, or already means something else in the same scope, in an edited file or in a barrel
- the old name, the `--define-in` file or the `--kind` does not exist, or a path is outside the project
- the symbol is a class member, an exported member of a namespace, or a global declaration
- the file with the definition has a syntax error

They list more uses they leave alone in `skipped_uses`: dynamic imports, `require`, mocks, nested namespaces, module objects stored in an object or array, own packages that do not resolve, `declare module` blocks, types in JSDoc, places outside `--in-file`, and files that have a syntax error or can't be read. `--define-in ./a.ts` now works.

`codemap apply --rows` and `--diff-input` still write exactly the rows they get. The rename itself is much faster in large repositories.
