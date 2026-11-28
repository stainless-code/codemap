---
"@stainless-code/codemap": minor
---

Report import resolution coverage at the end of indexing and in `codemap context` / `index_freshness`: resolved, external, and unresolved counts plus the top unresolved specifiers. When `impact`, `affected`, or `trace` return empty on an index where most local imports fail to resolve, the result carries a warning naming the unresolved ratio instead of looking like a clean graph.
