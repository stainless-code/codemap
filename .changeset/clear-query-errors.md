---
"@stainless-code/codemap": patch
---

Clearer errors for three small cases: ad-hoc SQL that writes through a `WITH ... INSERT` or an assigning `PRAGMA` (for example `PRAGMA user_version = 9`) is now rejected up front as read-only instead of surfacing a driver message, on the CLI and the query tool alike; `audit --base` in a shallow clone now says the history is shallow and how to fetch the rest (`git fetch --unshallow`); and `validate` normalizes redundant path segments, so `lib/../lib/utils.js` checks `lib/utils.js` instead of reporting it unindexed.
