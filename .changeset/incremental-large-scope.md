---
"@stainless-code/codemap": patch
---

An incremental run on Node no longer fails with "Maximum call stack size exceeded" when a change affects more than about 120,000 references, for example after switching branches in a project with 1,000 files.
