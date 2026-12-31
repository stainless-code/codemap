# codemap_mentions

Finds the texts that name a file which no import leads to: a path in a config,
a command in a script, a pattern that loads a whole folder. They are the rows of
the table `file_mentions`, for queries such as the recipe `unreached-files`.

```rust
let mentions = find_mentions(&db, &config, unlinked, None)?; // paths of the view unlinked_files
```

It reads every file that Git doesn't ignore, also those outside the index, all
at the same time on as many cores as there are.

| Module         | What it finds                                                                                |
| -------------- | -------------------------------------------------------------------------------------------- |
| `scan`         | what looks like the name of a file, in any text                                              |
| `patterns`     | `import.meta.glob`, `require.context`, a path with a variable, `node scripts/*.js`           |
| `names`        | which file a name means: from the folder of the text, the project, or the build of a package |
| `comments`     | whether a place is a comment, which loads nothing                                            |
| `includes`     | whether a page takes a file in, as `<<< @/snippets/a.ts` does                                |
| `strings`      | whether code only has the path in a string, or loads it                                      |
| `may_be`       | strings that may be the end of a path: `resolve(appDir, "plugins/router")`                   |
| `folders`      | folders that code or an option names, and the patterns in `glob(…)`                          |
| `configs`      | scripts beside a `package.json` that look like the config of a tool                          |
| `commands`     | whether a command only looks at the file, as `eslint src/a.ts` does                          |
| `looked_for`   | files whose name code looks for before it calls `import(path)`                               |
| `script_names` | exports of TypeScript that a text names: `["useEvent"]`, a template, a path, a page          |

What stands in a pattern is read by `load_patterns` of `codemap_js`, and which
files fit is decided by `load_patterns` of `codemap_modules`. `affected` and
`impact` use the same two, so all give the same answer.

In `script_names`, a name in quotes counts in every package, also in one that
doesn't depend on the package with the export. A rule against that would bring back
114 rows of `unimported-exports` in 13 projects, and 112 of them are exports of one
type test in redux-toolkit, which are there on purpose.

## Different from TypeScript

- A path in a string of code, as in `edit("src/a.ts")`, is no load, because nobody
  knows what the code does with it: `is_string` is 1, and `unreached-files` calls
  the file `possibly` used. `new Worker("./a.ts")`, `fork("./a.ts")` and a config
  such as `vite.config.ts` do load. TypeScript counts every string as a load.
- `import List from "./List"` in a page in Markdown loads the file, as Docusaurus
  and VitePress do. In an example between ` ``` ` it doesn't. TypeScript takes
  both for a note.
- A page also uses a file that it includes, such as `<<< @/snippets/a.ts` of
  VitePress or `{{#include a.rs}}` of mdBook, and a script that it tells its
  readers to run: `node scripts/a.js`. TypeScript takes both for a note.
- `base` of `import.meta.glob` counts. TypeScript leaves it out.
- `folders["pages"]` in a pattern leads to the field `pages`, and
  `folders[pages]` to none, because nobody knows the value. TypeScript has it the
  other way round.
- A file that is nested very deeply is read to its end, so the patterns behind
  such a place are found too.
- `eslint src/a.ts`, `prettier`, `tsc --noEmit`, `rm` or `git add` in a script run
  nothing, and `nodemon --watch "src/**"` runs only what stands behind it. So the
  file stays in the list, with `named_in`. TypeScript counts it as reached.
