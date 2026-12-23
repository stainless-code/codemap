---
"@stainless-code/codemap": patch
---

After a `codemap audit --base` or a pinned-version download stopped with Ctrl-C, the next one that builds a new copy or downloads now removes what it left behind: the unfinished copy under `.codemap/audit-cache/` or the download folder in the cache.
