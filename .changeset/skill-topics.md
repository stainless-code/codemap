---
"@stainless-code/codemap": minor
---

`codemap skill` now prints a topic index instead of the full document. Each topic line says when to reach for it and how to fetch it: run `codemap skill <topic>`, or read the MCP/HTTP resource `codemap://skill/<topic>`. `codemap skill --full` prints the complete document, and `codemap://skill/full` serves it over MCP and HTTP. `codemap://skill` now matches the CLI default (the topic index), each topic is listed as its own MCP resource, an unknown topic exits non-zero and lists the valid names, and `codemap rule` is unchanged. Existing pointer files that call `codemap skill` receive the index; its first lines explain how to fetch a topic or the full document.
