---
"@stainless-code/codemap": patch
---

Second names are gone; use the one that stays:

- `query --recipes-json` → `recipes --json`
- `CODEMAP_NO_WATCH=1` → `CODEMAP_WATCH=0`
- `CODEMAP_FORCE_WATCH=1` → `CODEMAP_WATCH=1`
- `CODEMAP_TEST_BENCH` → `CODEMAP_ROOT`
- `skipped_unindexed` (`ingest-churn` output) → `preserved_unindexed`
- `hubs` (`context` output) → `start_here.hub_leaders`, which lists at most 5 files; `query --recipe fan-in` lists 15
