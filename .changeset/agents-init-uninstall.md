---
"@stainless-code/codemap": patch
---

`codemap agents init --uninstall` removes only what init wrote: bundled `.agents/` files (a marked file goes even if edited), tool rule links or marked copies, the codemap section in `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / Copilot instructions, its MCP entries and Claude permission, and its git hook blocks. Your own text and files stay, and anything codemap is unsure about is kept and named. Scope it with `--agent`, `--targets`, `--all` or `--dir` as for install. The `.codemap/` index stays — delete that folder yourself if you want it gone.
