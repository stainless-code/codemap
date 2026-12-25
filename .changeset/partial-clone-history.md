---
"@stainless-code/codemap": minor
---

Indexing a partial clone (`git clone --filter=...`) no longer downloads the Git history file by file, which took many minutes. It now takes as long as in a full clone and works offline.

- With `--filter=blob:none`, commit counts, dates and `churn-complexity` are the same as in a full clone, apart from files that Git treats as binary: only a full clone can tell and leave them out. `lines_added` and `lines_removed` in `file_churn` are `null`, because they can't be measured without the old file contents. A query that shows them says so, and a gate that needs them fails instead of passing.
- With `--filter=tree:0`, no Git history is read, and answers about changes say why.
- `--base` and `audit` fetch the files of the base commit in one download with `--filter=blob:none` and in two with `--filter=tree:0`, instead of one per file. Without a network they say that the files are missing.
- `codemap query batch` says on stderr what is not measured, as a single query does.

To measure the lines, run `git config --unset remote.origin.partialclonefilter`, `git fetch --refetch` and `codemap --full`.
