---
"@stainless-code/codemap": patch
---

Indexing a huge generated or minified file is no longer quadratic in its calls: resolving a call's scope now loads the file's references once instead of querying the database per call. A single-line file with 60,000 functions indexes in about 3 seconds instead of about 6 minutes. Indexed results are unchanged.
