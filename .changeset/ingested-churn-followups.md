---
"@stainless-code/codemap": patch
---

Safer handling of manually added churn data. Ordinary Git and config churn work as before.

- Upgrading an older index no longer loses a manual value when the new churn data leaves out its file.
- Churn data is kept when Git is briefly unavailable in a linked worktree, and during runs that only check part of the project.
- If the configured `churn.file` can't be read, a full run clears old config rows. Outside a Git repository, it also clears old Git rows.
- A `churn.file` with no usable paths is reported as broken.
- `codemap ingest-churn --json`, MCP `ingest_churn` and HTTP `POST /tool/ingest_churn` now count skipped rows in `dropped_paths`.
