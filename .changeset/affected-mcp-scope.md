---
"@stainless-code/codemap": patch
---

The MCP and HTTP `affected` tools now answer from a scoped index on a project with no usable index, like `codemap affected` in the terminal. The test list is the same as after a full index, and the summary reports `coverage: "partial"` for that scoped answer instead of building the whole index first.
