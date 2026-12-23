---
"@stainless-code/codemap": patch
---

An index update that is killed halfway now leaves the previous index as it was, like a full rebuild already did. Before, `show`, `impact`, `trace` and queries with `--no-auto-index` could answer from a half-updated index without a word, and the next run had to rebuild everything. Now the next run updates the changed files again.
