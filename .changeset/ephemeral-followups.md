---
"@stainless-code/codemap": patch
---

Ephemeral follow-ups for `codemap query --ephemeral` and `createCodemap({ ephemeral: true })`:

- Re-running `createCodemap({ ephemeral: true })` on the same root is safe: it waits for the in-memory work already running, then indexes against the new config, instead of replacing the index a running operation owns.
- `cm.gate()` builds the in-memory index on first use, like `cm.queryAsync()`, instead of reporting the not-built refusal.
- A `changed`-scoped gate with `--base` evaluates in ephemeral mode against the in-memory index. An `introduced`-scoped gate with `--base` is still refused, because evaluating it would write a base snapshot under `<state-dir>/audit-cache/`; the refusal comes before any git process or index build.
- `cm.closeAsync()` returns the queued close, so a failure reaches the caller; `cm.close()` stays synchronous and never leaves an unhandled rejection.
- The limitations are unchanged: an ephemeral run writes nothing under `<state-dir>`, so data ingested out of band (`codemap ingest-churn`, `codemap ingest-coverage`) is absent and coverage recipes report no measured coverage (for example, `worst-covered-exports` lists exports at 0%). CLI help names `<state-dir>` rather than `.codemap/` when it describes those limits.
