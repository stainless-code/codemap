---
"@stainless-code/codemap": patch
---

A file in your own recipes folder that can't be loaded no longer stops every other recipe: it is named once on stderr, and only a call of that recipe fails, with the reason in one line.
