---
"@stainless-code/codemap": patch
---

Add `codemap verify`, which checks citations against a decision surface and the current index. Give it the surface `codemap query --surface` wrote plus what to check — `--cite <signal_id>` and/or `--doc <path>`, which is scanned for `sig_` tokens — and every cited id is re-run through the surface's own statement and recorded params, then reported as `valid` (row present, evidence unchanged), `stale` (row present, evidence changed) or `unknown` (id not in the surface, or the row is gone). Exits `0` when every citation is valid, `1` when any is stale or unknown, and `2` on usage or config errors such as an unreadable surface, params that no longer bind, or an index-schema mismatch. A multi-parameter surface replays its parameters in the order recorded in the surface; one without a recorded order is refused as a config error (`2`) rather than risking a mis-bound replay. `--json` prints the report.
