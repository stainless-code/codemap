---
"@stainless-code/codemap": patch
---

`codemap apply` and `codemap rename` now refresh an index from an older version before running, the same way `codemap query` does. With automatic indexing off, they stop and ask you to run `codemap --full` instead of reporting a raw database or SQL error. The same applies over MCP and HTTP.
