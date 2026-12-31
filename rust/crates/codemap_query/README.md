# codemap_query

Answers `codemap query`: SQL and recipes on the index, and what is done with their rows. It takes an open index and returns data. `apps/codemap/src/query` reads the command line and prints.

- **`Question`** is SQL, perhaps of a recipe, with its values, the files that count and a text to search for. `prepare(&db, &config)` fills the tables that exist for one query (`hits`, `file_mentions`, `module_object_uses`) and gives a `Prepared`, which knows the rows and the notices.
- **`Found`** are the rows: as SQL gave them, or completed with what stands in the files. It prints itself, and `into_objects()` makes JSON objects for everything below.
- **`Findings`** counts what a recipe found. Some have several rows for one finding.
- **`row_key`** says which row is the same one after an edit, and **`diff_rows`** which are new and gone. `introduced_rows` knows the groups of a recipe and moved files.
- **`signals`** gives rows a `signal_id` and an `evidence_hash`, so that an agent can cite them.
- **`Prepared::notices`** says what an answer doesn't know: missing coverage, no rules, a limit that cut the list. `not_measured` means that a count would be a lie.
- **`Measured`** wraps the SQL of a recipe that measures something: `--position` and `--base`. The values at the base come from `codemap_changes::base_values`.
- **`Batch`** answers several statements at once.
- **`format`** writes rows for other programs, also those of gates. **`group_rows`**, **`compare_with_baseline`** and **`surface`** are `--group-by`, `--baseline` and `--surface`.
- **`verify`** asks the question of a surface again, and says for each cited `signal_id` whether its row is still the same.

## Differences

- **A pattern or a path that fits no file is named,** with the folder that it probably means: in `boundaries` and `rules`, in `entryFiles`, and in parameters such as `path_prefix`. If nothing of the question can find anything, the answer isn't measured, so a gate fails. TypeScript finds nothing and passes. If the change of a gate with `--base` alters the setting too, it is only a message, because the old one counts until the merge.
- **A name that nothing in the index has is named, too,** in `call-path`, `type-ancestors`, `type-descendants` and `migrate-deprecated`, and a gate with it can't run. `call-path` with right names and no way between them says that. Recipes that look for a name as it is written, such as `find-call-sites`, say nothing: there, no rows is the answer.
- **`sarif`, `annotations` and `codeclimate`, also of `gate`, name files from the top of the repository.** GitHub and GitLab look for `packages/a/src/x.ts`, and find no `src/x.ts` of a project in `packages/a`. JSON and tables count from the project.
- **`package-mismatches` names aliases of the tsconfig that lead to no file,** and lists of unused code are called unsafe if an import fits a folder of the project, as `pg-face/table` fits `src/pg-face/src/table.js`: a bundler can have such an alias.
- **A list of unused code counts what it left out,** for each `why`: `3 look unused. 2 more may be used in a way that codemap can't follow: 2 whose whole module the code hands on. `include_uncertain=1` lists them.` JSON has it as `left_out` or in a line `@codemap/left-out`. TypeScript only names modules that are handed on whole, and calls the rest unused. If code loads a file by a path that only the running program knows, a message names the first such place.
- **`unreached-files` calls a file `possibly` used that exports nothing and does something when it runs,** as `scripts/seed.ts` does: somebody may start it by hand. A file with a syntax error is `unknown`. TypeScript lists both as unused.
- **An export that another file names to pass it on is `possibly` used,** in `export { x } from "./a"` as in `import { x }` and `export { x }`. Without its `export`, that file breaks. The row to begin with is the outer one. 0.18.1 calls both unused in the first form, and leaves out the inner one in the second.
- `query batch` says in a sentence what is wrong with its input. TypeScript prints the JSON of its checking library.
