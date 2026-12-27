---
"@stainless-code/codemap": patch
---

`impact` answers faster in projects where many functions share a name. It used to read every symbol named like one of the callers, now it reads the callers only.
