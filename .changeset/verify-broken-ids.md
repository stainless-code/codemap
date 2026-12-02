---
"@stainless-code/codemap": patch
---

`codemap verify` now reports a broken citation id in scanned text as `unknown` with reason `malformed` instead of skipping it, so a review with a mistyped or truncated id fails (exit 1) instead of passing.
