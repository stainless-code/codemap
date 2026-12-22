---
"@stainless-code/codemap": patch
---

`codemap apply` and `codemap rename` now refresh the index before they read it, as `codemap query` does. An index from an older version no longer stops them with a database or SQL error. With automatic indexing off, they ask you to run `codemap --full`. The same holds over MCP and HTTP.
