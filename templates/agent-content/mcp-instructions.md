# Codemap

An index of this project's code: symbols, calls, types, components, CSS, tests. It follows your edits. `search` finds a text in every file and names the function around each hit. Use it when you need that function next, for example for `impact`. For the lines alone, your own search is as good.

## Question → tool

- Where is X: `show`, its code with `source: true`. By part of a name: its `query`.
- What does a change to X reach: `impact`.
- All uses of X: recipe `find-symbol-references` with `name: X, file_path: <file>`. Calls named X: recipe `find-call-sites` with `callee: X`.
- Symbols with code, callers and callees: `explore`. How A reaches B: `trace`.
- Review or continue a change: `changes`. Which tests to run: `affected`. The project's limits: `gate`.
- Unused or deprecated code, type hierarchy, coverage, complexity, copies, import cycles, packages, renames: `query_recipe`. `context` lists the ids, `codemap://recipes` also the parameters, `codemap://recipes/<id>` has one.
- No recipe fits: `query` with SQL. Tables: `codemap://schema`.

## Against wrong answers

- Read the messages with an answer (`warning`, `@codemap/…`, `truncation`): the list may be cut, the index outdated or data missing. An empty list then proves nothing.
- A `null` number means not measured. Say that, don't report 0 or leave the row out.
- `impact` has every caller only if `terminated_by` is `exhausted`.
- The recipes named here show the first rows. `params: {row_limit: -1}` gives all.
- "No use found" isn't "unused". Check with `exported-functions-without-callers`, `unimported-exports` or, for files, `unreached-files`. `is_entry_file` = 1: loaded without an import.
- Names repeat. Choose the definition with `in`, in recipes with `file_path` or `define_in`.
- Cite findings in a review: get the rows from `decision_surface`, put their `signal_id` next to the claim, run `verify`. Never make up an id.

## More

`codemap://skill` lists the topics. In a shell: `codemap skill`.
