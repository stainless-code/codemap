---
"@stainless-code/codemap": patch
---

Honor Git ignore rules during full and incremental indexing. The next incremental run removes previously indexed files that are now ignored, including their full-text search rows.
