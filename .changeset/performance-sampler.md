---
"@stainless-code/codemap": patch
---

`--performance` uses less CPU to measure memory. It reads codemap’s own memory every 100 ms and asks about child processes every 500 ms.
