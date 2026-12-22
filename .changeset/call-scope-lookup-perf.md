---
"@stainless-code/codemap": patch
---

Huge generated or minified files are indexed much faster: codemap reads a file's references once instead of once per call. One file with 60,000 functions takes about 3 seconds instead of about 6 minutes. The results are the same.
