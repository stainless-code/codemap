---
"@stainless-code/codemap": patch
---

The MCP and HTTP `affected` tools now answer like `codemap affected` in the terminal when no usable index exists — for example a server started without the watcher, before its first full index. They index only the changed files' importer closure, report `coverage: "partial"`, and list the same tests as after a full index. A stale full index is now refreshed before the answer over MCP and HTTP (previously answered as-is). The summary reports `anchor_count` instead of the anchor paths on every transport.
