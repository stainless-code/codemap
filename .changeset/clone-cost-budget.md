---
"@stainless-code/codemap": patch
---

`--performance` now reports the clone detection phase as `clones_ms`. Enabling clones makes a full index about 13–19% slower and the database about 17–27% bigger on two measured repositories; after an edit, the clone pass runs again over all files (about 0.3–0.6 seconds there).
