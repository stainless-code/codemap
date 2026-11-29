---
anchor: global
category: Index / ops
---

Indexed file hashes when comparing the index against current disk contents.

Powers the `codemap validate` CLI: callers diff this list against on-disk content to detect stale entries without paying to re-read every file.
