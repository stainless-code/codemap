---
"@stainless-code/codemap": patch
---

`agents init --mcp --write` now edits existing MCP and Claude settings files in place: only the codemap entry changes, so your indentation, line endings, comments and numbers survive. Comments, trailing commas and a byte-order mark no longer stop the run; a file that cannot be read is named, the entry to add by hand is printed, the other tools are still written, and the run exits 1. A codemap entry you wrote yourself (another command, your own `env` or flags) is kept as it is unless you pass `--force` — that is not a failure, the run exits 0 — and configs that link outside the project are no longer written through.
