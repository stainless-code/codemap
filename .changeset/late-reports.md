---
"@stainless-code/codemap": patch
---

**A server answers faster when macOS is slow to report changes.** `show`, `impact`, `trace`, `explore` and `changes` over MCP and HTTP wait up to a quarter of a second for the system to report the last edit, and then codemap checks the files itself. After three late reports in a row, it now checks them right away for a minute, before it waits again. The answers count every saved edit, as before.
