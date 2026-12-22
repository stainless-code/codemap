---
"@stainless-code/codemap": patch
---

A CSS `@import` of another stylesheet in the project (`"./a.css"`, `"a.css"` or `url(./a.css)`) now links the two files, so `impact`, `affected` and `fan-in` include stylesheets. In stylesheets, URLs, package names and paths that look like one (`theme/a.css`) no longer count as unresolved local imports. A missing `./a.css` still does.
