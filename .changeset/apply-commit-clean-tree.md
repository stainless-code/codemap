---
"@stainless-code/codemap": patch
---

`apply --commit` (and `rename --commit`) now refuses before writing anything when a file it would edit has uncommitted changes, naming those files instead of silently committing your own lines in them. When the commit itself fails, the error now says the edits remain staged in the working tree, how to keep or undo them, and the exit code when git printed nothing.
