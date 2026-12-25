---
"@stainless-code/codemap": minor
---

Indexing a partial clone (`git clone --filter=...`) no longer downloads the Git history file by file, which took many minutes. It now takes as long as in a full clone and works offline.

- With `--filter=blob:none`, commit counts, dates and `churn-complexity` are the same as in a full clone. `lines_added` and `lines_removed` in `file_churn` are `null`, because they can't be measured without the old file contents. A query that shows them says so, and a gate that needs them fails instead of passing.
- With `--filter=tree:0`, no Git history is read, and answers about changes say why.
- `--base` and `audit` fetch the files of the base commit in one download instead of one per file.

To measure the lines, run `git config --unset remote.origin.partialclonefilter`, `git fetch --refetch` and `codemap --full`.
