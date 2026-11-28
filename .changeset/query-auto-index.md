---
"@stainless-code/codemap": minor
---

Queries and recipes build a missing index or refresh stale files before returning results. Set `autoIndex: false` in config or pass `codemap query --no-auto-index` to read the existing index. Library callers can use `queryAsync()` for automatic refreshes.
