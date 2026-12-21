# Bundled agent templates

`codemap agents init` copies these files into `<your-project>/.agents/`. Use **`codemap agents init --mcp`** to print IDE MCP config, **`codemap agents init --mcp --write`** (or the interactive prompt) to write it, and **`codemap agents init --uninstall`** to remove only codemap-managed entries — see [agents.md § MCP wiring](https://github.com/stainless-code/codemap/blob/main/docs/agents.md#mcp-wiring-via-agents-init). Since v1, both `rules/codemap.md` and `skills/codemap/SKILL.md` are **thin pointers**. The skill is served live as a topic index: `codemap skill` (CLI), `codemap://skill` (MCP / HTTP) list topics, `codemap skill <topic>` / `codemap://skill/<topic>` fetch one, and `codemap skill --full` / `codemap://skill/full` fetch the full document; `codemap rule` / `codemap://rule` serve the rule. The CLI, MCP and HTTP serve the same text.

Package upgrades carry today's content automatically; you don't normally edit the pointer files. To add your own project-specific rules / skills, drop **sibling** files (e.g. `.agents/rules/my-team-conventions.md`, `.agents/skills/my-domain/SKILL.md`) — the codemap pointers stay package-managed.

**Full docs:** [`docs/agents.md` on GitHub](https://github.com/stainless-code/codemap/blob/main/docs/agents.md) — pointer protocol, section assembler, IDE wiring (Cursor, Copilot, …), staleness detection.
