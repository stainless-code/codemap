---
"@stainless-code/codemap": patch
---

`codemap gate` now builds or refreshes the index before evaluating, using the same auto-index path and `Auto-indexed` stderr line as `codemap query`. Pass `--no-auto-index` (or set `autoIndex: false`) to read the existing index; a stale index is reported on stderr. MCP/HTTP `gate` tools refresh like MCP `query` and return freshness metadata, refresh failures exit 1 with the reason and no verdict, and the GitHub Action's explicit index step is followed by `gate --no-auto-index`.
