---
"@stainless-code/codemap": patch
---

A file in your own recipes folder that can't be loaded no longer stops every other recipe: it is named once on stderr, and only a call of that recipe fails, with the reason in one line. A comment with a glob at the top of your own recipe, such as `-- Files below src/*`, no longer stops every recipe with the error that this one is empty. The MCP and HTTP tool `save_baseline` now says that your own SQL is read-only when it would write to the index, instead of showing the raw SQLite message.
