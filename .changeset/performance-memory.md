---
"@stainless-code/codemap": patch
---

`codemap --performance` now also prints the peak memory of each phase, and its phases add up to the whole run: resolving calls, summary counts, publishing the index and "other" have their own lines. The memory includes worker threads. Child processes are included where the system has a usable `ps`, as on macOS and most Linux systems; elsewhere, for example on Windows, only the main process is counted.
