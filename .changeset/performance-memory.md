---
"@stainless-code/codemap": patch
---

`codemap --performance` now also prints the peak memory of each phase, and its phases add up to the whole run: resolving calls, summary counts, publishing the index and "other" have their own lines. The memory includes worker threads and, on macOS and Linux, child processes.
