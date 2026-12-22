---
"@stainless-code/codemap": patch
---

`codemap affected` now finds the tests of a deleted file that other files still import, over the CLI, MCP and HTTP. The importers' unresolved imports name the deleted path, so the run selects their tests instead of reporting an empty list as complete. A deleted file that nothing imports still returns no tests.
