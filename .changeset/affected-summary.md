---
"@stainless-code/codemap": patch
---

`codemap affected --json --with-summary` says whether the test list is complete. It prints `{matches, summary}`: the same rows, plus the number of tests, the deepest hop reached, index coverage, and `terminated_by`, which is `"depth"` when `max_depth` left files unvisited and `"exhausted"` otherwise. MCP sends the same summary in an `@codemap/affected_summary` block and HTTP in an `X-Codemap-Affected-Summary` header. The default rows don't change.
