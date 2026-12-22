---
"@stainless-code/codemap": patch
---

Clearer errors for three small cases: ad-hoc `WITH ... INSERT` / `DELETE` style writes now fail with a clear "Ad-hoc SQL is read-only" message (the driver refuses them on the read-only connection; the message translates that refusal for ad-hoc queries on the CLI and the query tool alike, including `--baseline` runs, while real errors such as a damaged index keep their original text); `audit --base` and `gate --base` in a shallow clone now say the history is shallow and how to fetch the rest (`git fetch --unshallow`); and `validate` normalizes redundant path segments, so `lib/../lib/utils.js` checks `lib/utils.js` instead of reporting it unindexed.
