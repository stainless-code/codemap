---
"@stainless-code/codemap": patch
---

Open query databases read-only and reject ATTACH, DETACH and VACUUM in ad-hoc SQL, so queries over the CLI, MCP and HTTP can no longer open or create database files outside the index.
