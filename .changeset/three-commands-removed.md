---
"@stainless-code/codemap": minor
---

**`ingest-churn`, `validate` and `apply --diff-input` are gone**, with their MCP tools and HTTP routes. The old names give an error that says what to use. In an MCP client, the tools are no longer in the list.

| Removed                                  | Use instead                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `codemap ingest-churn`, `ingest_churn`   | `"churn": { "file": "churn.json" }` in the config, with the same JSON                 |
| `codemap validate`, `validate`           | nothing: every question updates the index first. `git status` lists the changed files |
| `apply --diff-input`, `apply_diff_input` | `git apply`. A diff from `--format diff` needs `git apply --unidiff-zero`             |

- **Rows that `ingest-churn` loaded are dropped with this version.** Keep the JSON file and name it in the config. Codemap reads it again when it changes.
- `churn.file` replaces Git's history. `ingest-churn` only filled the files that Git doesn't know. So the JSON must name every file that you want to rank.
- When a `churn.file` gives no rows, the message of `churn-complexity` says so.
- `file_churn.source` is `git` or `config`, no longer `manual`. The table `file_churn_ingest` is gone.

The index format changed. The next command builds the index again by itself.
