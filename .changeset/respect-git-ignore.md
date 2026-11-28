---
"@stainless-code/codemap": patch
---

Honor Git ignore rules during full and incremental indexing. The next incremental run removes previously indexed files that are now ignored, including their full-text search rows.

Incremental indexing also removes missing files that Git's diff and status omit, including deleted untracked files.
