---
"@stainless-code/codemap": patch
---

**A server notices when macOS loses reports of changes.** When the service of macOS that reports changed files is overloaded, it leaves some out without a word. `show`, `impact`, `trace`, `explore` and `changes` over MCP and HTTP could then answer from before the last edit. Now codemap notices the gap, and for ten minutes each of these calls checks the files itself, as the command line always does.
