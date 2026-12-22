---
"@stainless-code/codemap": patch
---

`codemap agents init --uninstall` removes only what `agents init` wrote: unchanged or marked bundled files under `.agents/`, codemap's rule links or marked copies in tool folders, its section in `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `.github/copilot-instructions.md` with your surrounding text byte-identical, the `codemap` MCP entry when its command is a spawn form codemap writes, the `mcp__codemap__*` permission, and its git hook blocks. Anything else is kept and named with the reason, and links are never followed. `--agent`, `--targets`, `--all` and `--dir` scope it as for install; the user-global Windsurf MCP config is removed only with `--all` or an explicit `windsurf`. The `.codemap/` index stays — delete that folder yourself if you want it gone. A second run removes nothing.
