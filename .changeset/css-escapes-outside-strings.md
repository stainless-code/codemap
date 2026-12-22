---
"@stainless-code/codemap": patch
---

Fix CSS indexing around backslash escapes (such as `url(foo\'bar.svg)` or `.icon\(small`) and around `(`, quotes or `/*` inside an unquoted `url()`. These could hide a later `@import` or put a CSS variable on the wrong line. Run `codemap --full` to update stylesheets that are already indexed.
