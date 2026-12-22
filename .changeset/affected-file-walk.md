---
"@stainless-code/codemap": patch
---

`codemap affected` and the `high-crap-score` recipe now finish quickly on repos where many files import each other. Their time and memory no longer multiply with every layer of imports: on a 61-file example, `affected` drops from 12 s and 2.5 GB to 0.1 s and 93 MB. The rows they return are the same.
