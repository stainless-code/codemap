---
"@stainless-code/codemap": patch
---

After an update, `codemap audit --base` and `codemap gate --base` no longer compare against a copy of the base that the previous version had indexed. With such a copy, dependencies that the new version finds in both places were reported as added.
