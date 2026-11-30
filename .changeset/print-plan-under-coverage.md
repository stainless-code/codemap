---
"@stainless-code/codemap": patch
---

Close the `--print-plan` under-coverage gaps tracked by #387. A preview no longer trusts a stale index: with auto-index on it falls back to the disk scan (or `full` for a graph walk) and says the index is behind the checkout, while with auto-index off it reads the same stale index the run would. Directory-resolving importers (`./`, `../`, extensionless and directory paths) and import specifiers separated by comments are no longer dropped. A non-equality name predicate (`LIKE`, `IN`, …) and an index whose `calls` table predates `provenance` now plan `full` instead of under-planning. Quoted table names (`[references]`, `"calls"`, backticks) are recognised in recipe SQL, the call walk keeps the files that record traversed edges even when they declare neither endpoint, and every frontier read runs in one read transaction so a concurrent incremental commit cannot mix revisions.
