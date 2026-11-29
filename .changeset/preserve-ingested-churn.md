---
"@stainless-code/codemap": patch
---

Preserve manually ingested churn across `--full` and schema rebuilds, without letting it override derived churn. `codemap ingest-churn` rows live in a `file_churn_ingest` user-data table that survives `dropAll()`; they are restored into `file_churn` **only on a pass with no derived churn source** (no usable Git history and no configured `churn.file`). When Git history or config `churn.file` exists, the derived rows win and the preserved copy is left untouched — not applied, not deleted. The preserved copy is never pruned against the current `files` snapshot (a thin or empty `--full` run hides rows instead of destroying them; the restore filters to indexed paths), and pre-#380 legacy adoption now keys on that same predicate instead of the `json|` marker, so a non-Git manual ingest survives the first rebuild after upgrade. Rows last written by Git or by config `churn.file` (`meta.churn_source`) are never adopted as user data.
