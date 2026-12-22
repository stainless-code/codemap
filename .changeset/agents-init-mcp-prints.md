---
"@stainless-code/codemap": patch
---

`codemap agents init --mcp` now prints the MCP config instead of writing it. Add `--write` to write it: `--mcp --write`, or `--write` alone. A bare run writes only `.agents/` and codemap's own `.codemap/` state. New flags choose the exact scope: `--agent <ids>` (also `vscode`, `claude-code` and `gemini`), `--targets <ids>`, `--all`, and `--detect`, which wires only hosts that already have a setup in the project. With `--agent`, `--targets`, `--all` or `--detect`, a run also writes the rule or instructions files for the selected tools. `--dir <path>` initializes exactly that folder instead of the project root. Your home folder is written only with `--all` or when you name `windsurf`.
