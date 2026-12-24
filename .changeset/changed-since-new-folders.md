---
"@stainless-code/codemap": patch
---

`query --changed-since`, `changed_since` over MCP and HTTP, and gates with `scope: "changed"` now include the files of a new folder that is not in git yet. Before, codemap left them out, so such a gate could pass by mistake.
