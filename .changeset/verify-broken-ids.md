---
"@stainless-code/codemap": patch
---

`codemap verify` now reports most broken citation ids in scanned text as `unknown` with reason `malformed` instead of skipping them, so a review with a mistyped or truncated id fails (exit 1) instead of passing.
