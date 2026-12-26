# Codemap

An index of this project's code: symbols, imports, calls, references, types, components, CSS, tests. Ask it where something is, who uses it and what a change reaches. For logic, strings and comments, search or read the files. It follows your edits.

## Question → tool

- Where is X: `show`. With source: `snippet`. By part of a name: their `query`.
- Who uses X, what does a change to it reach: `impact`. The line of each call: recipe `find-call-sites` with `callee: X`.
- Several symbols with source: `explore`. One and its neighbours: `node`. How A reaches B: `trace`.
- Review or continue a change: `changes`. Which tests to run: `affected`. The project's limits: `gate`.
- Unused or deprecated code, type hierarchy, coverage, complexity, copies, import cycles, packages, renames and more: `query_recipe`. `context` lists the ids, `codemap://recipes` also the parameters, `codemap://recipes/<id>` all about one.
- No recipe fits: `query` with SQL. Tables: `codemap://schema`.

## Against wrong answers

- Read the messages that come with an answer (`warning`, `@codemap/…`, `truncation`). They say when a list is cut, the index outdated, or data or a feature missing. An empty list then proves nothing.
- A `null` number means not measured. Say that, don't report 0, and don't leave the row out.
- Recipes with `row_limit` show only the first rows. `params: {row_limit: -1}` gives all, `group_limit` likewise.
- "No use found" isn't "unused". Check with recipe `exported-functions-without-callers` or `unimported-exports`: `is_entry_file` = 1 means that something loads the file without an import.
- Names repeat. Choose the definition with `in`, in recipes with `file_path` or `define_in`.
- Cite findings in a review or report: get the rows from `decision_surface`, put their `signal_id` next to the claim, then run `verify`. Never make up an id.

## More

`codemap://skill` lists the topics, `codemap://skill/<topic>` has one. In a shell: `codemap skill`, `codemap skill <topic>`.
