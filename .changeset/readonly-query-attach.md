---
"@stainless-code/codemap": patch
---

Ad-hoc SQL (CLI, MCP and HTTP `query` / `query_batch`) now runs on a read-only database connection and must start with `SELECT`, `WITH`, `VALUES`, `EXPLAIN` or `PRAGMA`. Statements that could open or create files outside the index, such as `ATTACH` and `VACUUM INTO`, are rejected with an explanatory error.
