---
"@stainless-code/codemap": minor
---

Use `codemap gate --base <ref>` to apply thresholds to newly introduced findings or to findings in changed files. Both scopes compare against the merge base with HEAD. Default row keys ignore integer `id` and `*_id` values so reindexing can reassign those IDs without introducing findings.
