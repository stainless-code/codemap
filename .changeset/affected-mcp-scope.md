---
"@stainless-code/codemap": patch
---

The MCP and HTTP `affected` tools now answer like `codemap affected` in the terminal when no usable index exists — for example a server started without the watcher, before its first full index. They index only the changed files' importer closure, report `coverage: "partial"`, and list the same tests as after a full index. A stale full index is refreshed before the answer, as before. Over HTTP the summary header carries `anchor_count` instead of every anchor path.
