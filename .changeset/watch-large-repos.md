---
"@stainless-code/codemap": patch
---

`codemap mcp`, `codemap serve` and `codemap watch` now work on macOS in projects with more than about 10,000 files. The file watcher kept one file open per watched file, so every query failed with `spawn EBADF`. On macOS and Windows, codemap now uses a single system watch for the whole project, and the watcher also stops at once.
