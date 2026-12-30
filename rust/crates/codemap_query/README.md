# codemap_query

Answers `codemap query`: SQL and recipes on the index, and what is done with their rows. It takes an open index and returns data. `apps/codemap/src/query` reads the command line and prints.

- **`Question`** is SQL, perhaps of a recipe, with its values and the files that count. `rows(&db)` gives `Rows`, and `to_objects()` makes JSON objects of them, for everything below.
- **`Findings`** counts what a recipe found. Some have several rows for one finding.
- **`row_key`** says which row is the same one after an edit, and **`diff_rows`** which are new and gone. `introduced_rows` knows the groups of a recipe and moved files.
- **`signals`** gives rows a `signal_id` and an `evidence_hash`, so that an agent can cite them.
