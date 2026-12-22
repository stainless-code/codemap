---
"@stainless-code/codemap": patch
---

The first name lookup or `codemap affected` in a project without an index no longer reads the whole Git history. The first query that needs churn builds the full index, and `codemap ingest-churn` accepts files that are not indexed yet.
