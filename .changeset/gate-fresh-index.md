---
"@stainless-code/codemap": patch
---

`codemap gate` now builds or refreshes the index before evaluating, using the same auto-index path, `Auto-indexed` stderr line and lock as `codemap query`. `--no-auto-index` and `autoIndex: false` skip the refresh but run the real freshness check (including uncommitted edits), warn on stderr and in `index_freshness`, and still print the verdict; a missing index is refused by name (`codemap gate: no index …`, naming `autoIndex` when config is the reason). `--list`, an empty gate list and a scoped gate without `--base` do no index work. MCP/HTTP `gate` tools and API `gate()` refresh like `query` (API accepts `{ noAutoIndex: true }` and adds optional `index_freshness` only when indexing ran or the index was stale; formatted strings stay unchanged); refresh failures return an error and no verdict, and the remaining `query --no-auto-index` readers keep their existing cheap check.
