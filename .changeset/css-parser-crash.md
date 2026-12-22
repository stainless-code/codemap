---
"@stainless-code/codemap": patch
---

A stylesheet that crashes the CSS parser no longer stops indexing. codemap names the file, lists it in `parse_errors`, and indexes everything else. Before, one such file made the whole project impossible to index.
