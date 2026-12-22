---
"@stainless-code/codemap": patch
---

`codemap agents init --mcp` now prints the MCP config instead of writing it. Add `--write` to write it: `--mcp --write`, or `--write` alone. A run without either writes only `.agents/` and codemap's own `.codemap/`. New flags choose the exact scope: `--agent <ids>` (also `vscode`, `claude-code` and `gemini`), `--dir <path>` and `--all`. Nothing outside the project is written unless you use `--all` or name `windsurf`.
