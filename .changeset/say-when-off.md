---
"@stainless-code/codemap": patch
---

Codemap now says when an answer is empty because something is off or missing, and how to get it:

- copied-code detection (`clones`) or full-text search (`fts5`) is off
- no coverage data is loaded, or the index has no Git history
- a recipe asks about exports, and files export with `module.exports` or `exports.name`, which Codemap can't read. The message names some of them.

This works for recipes and for your own SQL. The command line prints the message to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`. The rows and the JSON stay as they were.

`codemap gate` now fails with this message, whatever the `level` of the gate, and `codemap query … --ci` exits with 1. Before, such a check passed. For exports they fail only when more files use CommonJS exports than ES exports. `untested-and-dead` and `high-crap-score` still work without coverage data.
