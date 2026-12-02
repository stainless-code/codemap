---
"@stainless-code/codemap": patch
---

`codemap verify` now reports most broken citation ids in scanned text as `unknown` with reason `malformed` instead of skipping them, so a review with a broken id that is detected fails (exit 1) instead of passing.
