---
"@stainless-code/codemap": patch
---

The first name lookup or `codemap affected` in a project without an index no longer reads the whole Git history. The first query that needs churn builds the full index, and with a partial index `codemap ingest-churn` also accepts project files that are not indexed yet.
