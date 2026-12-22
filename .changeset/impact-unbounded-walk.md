---
"@stainless-code/codemap": patch
---

`codemap impact --depth 0` now finishes in well under a second on densely connected files and symbols. It visits each one once instead of following every path, which could take minutes and gigabytes of memory. Results are the same at every depth.
