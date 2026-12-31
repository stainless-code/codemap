# Codemap

An index of this project's code: symbols, calls, types, components, CSS, tests. It follows your edits.

## Question → tool

- Where is X: `show`, its code with `source: true`. By part of a name: its `query`.
- Who calls, extends or implements X, what breaks if it changes: `impact`, also for a file, a property or `Enum.Member`.
- Symbols with code, callers and callees: `explore`. How A reaches B: `trace`.
- Tests to run for a changed file, or for a package that you update: `affected`.
- Move or rename a file with all its imports: `move`. A symbol: `apply` with `rename-preview`.
- Review or continue a change: `changes`. The project's limits: `gate`.
- A message, setting or other text, and the function around it: `search`.
- Unused or deprecated code, type hierarchy, coverage, complexity, copies, import cycles, packages: `query_recipe`. All uses of a name: its recipe `find-symbol-references` with `name` and `file_path`.
- No recipe fits: `query` with SQL.

You work in another git worktree than this server? Give its full path as `root` in each call. Without it, you read about other files than yours.

## Against wrong answers

- Read the messages with an answer (`warning`, `@codemap/…`, `truncation`): the list may be cut, the index outdated or data missing. An empty list then proves nothing.
- A `null` number means not measured. Say that, don't report 0 or leave the row out.
- Recipes show the first rows. `params: {row_limit: -1}` gives all. Pass `path_prefix` with it.
- "No use found" isn't "unused". Check with `exported-functions-without-callers`, `unimported-exports` or, for files, `unreached-files`. `is_entry_file` = 1: loaded without an import.
- Names repeat. Choose the definition with `in`, in recipes with `file_path` or `define_in`.
- Cite findings in a review: get the rows from `decision_surface`, put their `signal_id` next to the claim, run `verify`. Never make up an id.

`codemap://skill` lists more topics. In a shell: `codemap skill`.
