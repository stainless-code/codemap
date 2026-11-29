---
"@stainless-code/codemap": patch
---

Preserve manually ingested churn across `--full` and schema rebuilds. `codemap ingest-churn` rows now live in a `file_churn_ingest` user-data table that survives `dropAll()` and is re-applied over the derived `file_churn` rows after every refresh, so non-Git data is no longer lost while Git-derived churn still refreshes.
