---
"@stainless-code/codemap": patch
---

Queries, and `codemap` without changes, are two to three times faster on large repositories: checking whether the index is current now takes one look at the project instead of several. Updating the index after a branch switch or a large pull is up to seven times faster in projects with many JSX files.
