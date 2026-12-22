---
"@stainless-code/codemap": patch
---

A stylesheet that crashes or hangs the CSS parser no longer stops indexing. codemap names the file, lists it in `parse_errors`, and indexes everything else. Before, one such file made the whole project impossible to index. For this, stylesheets are parsed in a separate process. Where codemap can't start one, a crash still ends the run.
