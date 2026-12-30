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

- `--ephemeral` always indexes the whole project. TypeScript reads only a few files for some recipes, because a whole index takes it longer.
- `query batch` says in a sentence what is wrong with its input. TypeScript prints the JSON of its checking library.

## Still missing

- `--print-plan`, and an index of some files only.
