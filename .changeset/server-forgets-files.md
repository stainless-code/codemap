---
"@stainless-code/codemap": patch
---

A running server no longer remembers whether a file exists from one index update to the next. After a branch switch that changed `.gitignore` or many files, or after a build into an ignored folder, the next edit of an importing file could lose the link to the file it imports. `affected` and `impact` then missed it until that file was indexed again.
