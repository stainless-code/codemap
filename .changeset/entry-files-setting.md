---
"@stainless-code/codemap": minor
---

**A project can name the files that something loads without an import**, such as migrations that run by their folder:

```json
{ "entryFiles": ["db/migrations/**", "**/*.credentials.ts"] }
```

- `unimported-exports` and `exported-functions-without-callers` mark these files with `is_entry_file` = 1 and list them last. Rows are not dropped. The new column `entry_rule` says why a file counts: `built-in` or `setting`.
- Your own recipes that read `framework_entry_files` get these files without a change. The view has the new column `rule`.
- The patterns are SQLite GLOB, as in `boundaries`. A pattern that matches no indexed file is named in a message.
- A change of the setting counts from the next query on, also in a running MCP or HTTP server. `gate --base` takes it from the merge base.

The index format changed. The next command builds the index again by itself.
