---
"@stainless-code/codemap": patch
---

Bound the star-route cache for barrels with heavily overlapping exports, in memory and CPU. A star barrel retains its name → branches table only while it fits a graph-wide branch-reference budget (`STAR_ROUTE_CACHE_LIMITS`); past it the barrel keeps a file → targets index within a reach-entry budget and answers each lookup from the files that export the name, instead of holding the full name × star-target cross-product or rescanning every target's reach per lookup. `re_export_chains` rows are unchanged. On the 500-relay / 4,000-name corpus from #381 the pass holds ~4 MiB of live heap; on the `wide` probe — route memory just past the ceiling, wide reaches, non-ambiguous names — it retains 60,000 branch references where an unbounded pass retains 100,000 and completes in about a quarter of that pass's time (`bun run perf:star-routes`, `bun run perf:star-routes -- --shape wide`).
