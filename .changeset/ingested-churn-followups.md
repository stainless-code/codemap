---
"@stainless-code/codemap": patch
---

Ingested churn edges left after the provenance work (#398). No ordinary Git or config churn is affected.

**A legacy upgrade can no longer lose a row when the preview and the refresh disagree.** The pre-upgrade gate judges the index snapshot the rebuild is about to discard, so the refresh that follows could cover one path less than the preview promised — a narrowed `include` drops a previewed path, `churn.file` becomes unreadable in between, or `git log` fails after the drop — and the legacy value was gone. Adoption now copies the legacy rows into a staging table (`file_churn_legacy`) before dropping, and the refresh promotes every row it did not replace into the preserved set as manual churn, so all three cases keep the value (hidden, not destroyed, while a narrowed scope hides the path) instead of dropping it.

**Derived rows are kept or cleared on the right evidence.** A linked worktree whose git dir is momentarily unavailable answers `not a git repository: <gitdir>`; that is now read as "Git could not answer" and keeps its derived rows, instead of being taken for a checkout that will never have a Git repository. A configured but unreadable `churn.file` now still reaches the work-tree check, so a full refresh in a checkout that is genuinely not a Git work tree clears the stale `source = 'git'` rows it could never reproduce. And clearing every derived row is a full-refresh decision: an idle, deletion-only or scoped pass no longer deletes config churn it never recomputed.

**Ingest output reports what normalization discarded.** `codemap ingest-churn --json`, MCP `ingest_churn` and HTTP `POST /tool/ingest_churn` gain `dropped_paths` for payload rows whose path resolved outside the project root or repeated a path an earlier row already claimed; the CLI summary line says so too. A config `churn.file` whose every path normalizes away is now treated as a broken payload (so a full refresh clears its stale rows) rather than as a valid file that merely shares no path with the index.
