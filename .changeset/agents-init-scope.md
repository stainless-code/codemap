---
"@stainless-code/codemap": minor
---

`codemap agents init` is now scoped and reversible. A bare run writes only `.agents/` (plus codemap state under `.codemap/`). Plain `--mcp` now prints the MCP config instead of writing it — pass `--mcp --write` to write. New flags: `--detect` (only hosts that already have a setup), `--agent`, `--dir` and `--all` (exact scope), `--list` and `--check` (read-only reports; `--check` exits non-zero when out of date), and `--uninstall` (removes only codemap-managed entries; edited or foreign files are kept). Explicit removals stay removed on later default runs. The MCP install label now requires the package to be actually installed under `node_modules/`, not just named in `package.json`.
