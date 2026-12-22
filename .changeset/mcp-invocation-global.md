---
"@stainless-code/codemap": patch
---

`codemap agents init --mcp-invocation global` writes MCP configs that call a global `codemap` on PATH directly, with no per-launch package-manager wait. `auto` (the default) keeps today's detection, so existing configs and the GitHub Action are unchanged. If no `codemap` is on PATH, init still writes the global config and warns to install codemap globally (Homebrew or npm).
