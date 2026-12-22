---
"@stainless-code/codemap": patch
---

A full index of a very large repository no longer runs out of memory. Codemap now reads and stores 1,000 files at a time, so a repository like VS Code (19,000 files) can be indexed with Node's default settings. A file that can't be read no longer shows up as an import or re-export target.
