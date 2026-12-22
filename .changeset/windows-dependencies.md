---
"@stainless-code/codemap": patch
---

On Windows, codemap now finds the links between files. Before, no import resolved to an indexed file, so dependents, impact, affected tests and unused exports were wrong. Run `codemap --full` once on Windows.
