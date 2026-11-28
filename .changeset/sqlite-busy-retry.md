---
"@stainless-code/codemap": patch
---

Retry transient SQLite lock contention during indexing and read-only queries. Persistent lock errors report which operation ran out of retries.
