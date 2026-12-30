# codemap_query

Answers `codemap query`: SQL and recipes on the index, and what is done with their rows. It takes an open index and returns data. `apps/codemap/src/query` reads the command line and prints.

- **`Question`** is SQL, perhaps of a recipe, with its values and the files that count.
- **`Findings`** counts what a recipe found. Some have several rows for one finding.
- **`row_key`** says which row is the same one after an edit.
