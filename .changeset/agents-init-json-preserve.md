---
"@stainless-code/codemap": patch
---

`agents init --mcp --write` now edits existing MCP and Claude settings files in place: only the codemap entry changes, so your indentation, line endings, comments and numbers survive. Comments, trailing commas and a byte-order mark no longer stop the run; a file that cannot be read is named, the entry to add by hand is printed, the other tools are still written, and the run exits 1. A codemap entry you wrote yourself is kept unless you pass `--force`, and configs that link outside the project are no longer written through.
