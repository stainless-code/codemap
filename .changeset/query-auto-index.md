---
"@stainless-code/codemap": minor
---

Queries and recipes build a missing index or refresh stale files before returning results. Set `autoIndex: false` in config or pass `codemap query --no-auto-index` to read the existing index. CLI stdout and HTTP bodies keep their array shape. The CLI reports indexing on stderr, HTTP uses the `X-Codemap-Auto-Indexed` header, and MCP uses a separate freshness content block for array results. Library callers can use `queryAsync()` for automatic refreshes.
