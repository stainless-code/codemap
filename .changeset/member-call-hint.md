---
"@stainless-code/codemap": patch
---

**A query for the calls of a method no longer comes back empty without a word.** The index stores such a call with its object, as `moduleRef.addProvider`. `SELECT * FROM calls WHERE callee_name = 'addProvider'` now brings a message that says so, with the number of calls and the condition that finds them. The message comes with your own SQL in the terminal, over MCP and over HTTP.
