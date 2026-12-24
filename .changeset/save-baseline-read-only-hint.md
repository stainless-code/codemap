---
"@stainless-code/codemap": patch
---

The MCP and HTTP tool `save_baseline` now says that your own SQL is read-only when it would write to the index, instead of showing the raw SQLite message.
