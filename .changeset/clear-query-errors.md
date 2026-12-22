---
"@stainless-code/codemap": patch
---

Clearer errors for three small cases. `codemap query` and the query tools say "Ad-hoc SQL is read-only" for `WITH ... INSERT` and `WITH ... DELETE`, where they showed a message of the database driver. `audit --base` and `gate --base` in a shallow clone say that the history is shallow and how to fetch the rest (`git fetch --unshallow`). `validate lib/../lib/utils.js` checks `lib/utils.js` instead of reporting it unindexed.
