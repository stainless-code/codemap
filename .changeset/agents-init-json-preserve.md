---
"@stainless-code/codemap": patch
---

`agents init --mcp --write` now edits existing MCP and Claude settings files in place: only the codemap entry changes, so your indentation, line endings, comments and numbers survive. Comments, trailing commas and a byte-order mark no longer stop the run; a file that cannot be read is named, the entry to add by hand is printed, the other tools are still written, and the run exits 1. A codemap entry you wrote yourself (another command, your own `env`, flags or `disabled` setting) is kept as it is unless you pass `--force` — that is not a failure, the run exits 0; `--force` replaces your entry too, and while your entry stands the Claude permission for it is skipped and said so. Configs that reach outside the project through a link — the file, a folder on its path, or a chain of links — are no longer written through, and a refused instruction file (such as `CLAUDE.md`) is named as failed while the other targets still run, exit 1.
