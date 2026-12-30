# codemap_query

Answers `codemap query`: SQL and recipes on the index, and what is done with their rows. It takes an open index and returns data. `apps/codemap/src/query` reads the command line and prints.

- **`Question`** is SQL, perhaps of a recipe, with its values and the files that count. `rows(&db)` gives `Rows`, and `to_objects()` makes JSON objects of them, for everything below.
- **`Findings`** counts what a recipe found. Some have several rows for one finding.
- **`row_key`** says which row is the same one after an edit, and **`diff_rows`** which are new and gone. `introduced_rows` knows the groups of a recipe and moved files.
- **`signals`** gives rows a `signal_id` and an `evidence_hash`, so that an agent can cite them.
- **`Question::notices`** says what an answer doesn't know: missing coverage, no rules, a limit that cut the list. `not_measured` means that a count would be a lie.
- **`format`** writes rows for other programs, also those of gates. **`group_rows`**, **`compare_with_baseline`** and **`surface`** are `--group-by`, `--baseline` and `--surface`.
- **`verify`** asks the question of a surface again, and says for each cited `signal_id` whether its row is still the same.

## Still missing

- The tables that exist for one query: `hits`, `file_mentions`, `module_object_uses`.
- The edit rows of `unused-imports` and `migrate-import-source`, and the formats `diff` and `diff-json`.
- Notices about imports of the project's own packages and aliases that nobody can follow, about files that `include` or a sparse checkout leaves out, about unclear exports, and those of `find-symbol-references` and `rename-preview`.
- `--text`, `--ephemeral`, `--position`, `--base`, `--print-plan`, `query batch`, and an index of some files only.
