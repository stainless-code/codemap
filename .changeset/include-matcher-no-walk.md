---
"@stainless-code/codemap": patch
---

Queries with a configured `include` no longer walk the whole project folder on every run. The patterns people write — a folder with `/**`, `/*` or `/<ext>`, extension patterns at any depth, a literal file, and `!` exclusions — are now matched directly against the file list from Git; only other patterns still walk the folder. On a 5,000-file project with `include: ["src/**/*.ts"]`, a query drops from 139 ms to 114 ms and `show` from 138 ms to 113 ms (built package, median of alternating runs); with 300 files the drop is about 8 ms. Without `include`, timings are unchanged.
