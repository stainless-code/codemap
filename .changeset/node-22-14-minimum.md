---
"@stainless-code/codemap": patch
---

Node `>=22.14.0` is now required: Node 22.12, 22.13 and 23.0 to 23.5 crash codemap's SQLite module with a segfault and no message. On an older Node the CLI prints one line saying which version it needs and exits 1, before loading the native module. Bun is unaffected.
