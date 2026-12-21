---
"@stainless-code/codemap": patch
---

`codemap skill` now prints a short topic index instead of the whole document. Run `codemap skill <topic>` for one topic or `codemap skill --full` for everything. Over MCP and HTTP, `codemap://skill` returns the index, `codemap://skill/<topic>` one topic and `codemap://skill/full` everything. If codemap prints a pointer warning, run `codemap agents init --force` once to refresh the files it wrote.
