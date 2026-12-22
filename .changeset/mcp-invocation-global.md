---
"@stainless-code/codemap": patch
---

`codemap agents init --mcp --write --mcp-invocation global` writes MCP configs that call a global `codemap` on PATH directly, with no per-launch package-manager wait (without `--write` the flag only prints). `auto` (the default) keeps today's detection, so existing configs and the GitHub Action are unchanged. If no `codemap` is on PATH, init warns that these configs need one, naming `npm install -g @stainless-code/codemap` or `brew install stainless-code/tap/codemap`.
