---
"@stainless-code/codemap": patch
---

Bound the star-route cache for barrels with heavily overlapping exports. A star barrel now retains its name → branches table only while it fits a graph-wide branch-reference budget (`STAR_ROUTE_CACHE_LIMITS`) and recomputes routes per lookup past it, instead of holding the full name × star-target cross-product. `re_export_chains` rows are unchanged; the 500-relay / 4,000-name corpus from #381 drops from ~250 MiB to ~8 MiB of live heap during the re-export pass (`bun run perf:star-routes`).
