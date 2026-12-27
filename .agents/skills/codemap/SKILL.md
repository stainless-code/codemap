---
name: codemap
description: Query codebase structure via SQLite instead of scanning files. Use when exploring code, finding where symbols are defined, tracing who imports what, listing components / hooks / CSS variables / deprecated symbols, walking dependency or call graphs, or auditing structural changes on a PR.
---

<!-- codemap-init:managed -->

# Codemap skill

Skill content is served live by the installed `codemap` CLI as a topic index, so version bumps carry today's reference automatically — no `agents init` re-run needed.

- **CLI:** `codemap skill` → topic index; `codemap skill <topic>` → one topic; `codemap skill --full` → full markdown
- **MCP:** read resource `codemap://skill` → topic index (`codemap://skill/<topic>` per topic, `codemap://skill/full` for the full skill)
- **HTTP:** `GET /resources/{encoded-uri}` against `codemap serve`

In a report, review or PR comment, put `[codemap:<signal_id>]` next to every finding, so that readers can check it. `codemap query --recipe <id> --surface <file>` saves the rows with their ids, `codemap verify --surface <file> --doc <report>` checks the text. More: `codemap skill citations`.

If `codemap` prints a pointer-protocol warning on startup, re-run `codemap agents init --force` to refresh this template.

<!-- codemap-pointer-version: 2 -->
