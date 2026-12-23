---
"@stainless-code/codemap": patch
---

The column range of a declared name now stops after the name. It used to include `?`, `!` and the type annotation (`name_column_end` in `symbols`, `column_end` in `references` and `function_params`), so editing the ranges of `find-references` also removed the type.
