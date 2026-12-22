---
"@stainless-code/codemap": patch
---

The skill now names the citation rules where agents start a report: the overview, the recipes and audit topics, and the `unimported-exports` recipe say how to save a surface with `codemap query --surface` and put each finding's `[codemap:sig_...]` token next to its claim. The address `codemap://symbols/{name}` now answers over MCP as documented, not only the form with `?in=`, and `?in=` accepts paths with `+`. The `codemap audit` example for CI now passes the `--base` it needs and fails when the audit itself fails.
