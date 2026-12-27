---
"@stainless-code/codemap": patch
---

**An import of a file that isn't indexed is right again as soon as the file comes or goes.** Before, `imports.resolved_path` kept its old value until the importing file changed or you ran `codemap --full`. This concerned styles, images and generated code that Git ignores.

- When you delete `x.scss`, the import of `./x.scss` leads nowhere with the next command. When a build creates `src/gen/g.ts`, the import of `./gen/g` leads there.
- The same goes for an alias, a dynamic import, a build of one of your own packages, and a package that you install or remove.
- A running server and `codemap watch` notice such files too, also in folders that Git ignores. A package that you install or remove counts from the next query or changed file. After an edit inside an installed package, run `codemap --full` as before.

The next command builds the index again by itself.
