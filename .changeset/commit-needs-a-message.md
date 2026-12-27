---
"@stainless-code/codemap": patch
---

`codemap apply` and `codemap rename` refuse `--commit` without a message, such as `--commit --yes`. They changed the files and left out the commit without a word.
