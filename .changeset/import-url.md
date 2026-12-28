---
"@stainless-code/codemap": patch
---

**`codemap apply migrate-import-source` changes `@import url(old.css)` too.** Before, one such line stopped the whole run, and the correct `@import "old.css"` beside it stayed as it was. Now each of these changes:

```css
@import url(old.css);
@import url("old.css") print;
@import "old.css";
@import url(old.css) screen; /* old.css stays here */
```

A new name with a space or a bracket gets its backslashes in `url()`: `url(\(app\)/new.css)`.
