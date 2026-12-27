---
"@stainless-code/codemap": patch
---

**A file with very many blank lines no longer slows down the index.** The search for `codemap-ignore-…` comments took a time that grew with the square of the number of blank lines. An index with `reallyLargeFile_test.go` of TypeScript, 584 kB of mostly blank lines, took 40 s.
