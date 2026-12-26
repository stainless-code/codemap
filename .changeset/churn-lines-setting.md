---
"@stainless-code/codemap": minor
---

**A full index is faster, because Git counts added and removed lines only when you ask for it.** For these counts Git compares every version of every file. On excalidraw (4,217 commits) a full index takes 3.0 s instead of 4.7 s. Commit counts, `weighted_commits` and `churn_trend` stay the same.

- Turn the lines on with `"churn": { "lines": true }` in the config, or with `codemap --with-churn-lines`, which lasts until that setting changes. Codemap then reads the Git history again, and nothing else.
- `churn-complexity` shows them: `lines_added` and `lines_removed` say how many lines the commits of a file added and removed.
- Without the setting, both columns are `null` (not measured). An answer that has them says so and names the setting.
- A partial clone never downloads old files for them. With the setting on, the message says what the clone lacks.
- Files that Git treats as binary, for example a `package-lock.json` with `-diff` in `.gitattributes`, now have rows in `file_churn` with their commits, so source files among them can appear in `churn-complexity`. Before, only partial clones had them. Their lines are `null` if Git treats the file as binary in any of the commits, also with the setting on.
- `churn.file` and `ingest-churn`: rows without `lines_added` and `lines_removed` are stored as `null`, no longer as 0, and an answer that has them says so. Load the file again to replace the zeros of an earlier `ingest-churn`.
