---
"@stainless-code/codemap": patch
---

A CSS `@import` of another stylesheet in the project (`"./a.css"`, `"a.css"` or `url(./a.css)`) now links the two files, so `impact`, `affected` and `fan-in` include stylesheets. Package names and URLs no longer count as unresolved local imports in stylesheets. A missing stylesheet still does.
