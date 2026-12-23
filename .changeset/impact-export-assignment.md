---
"@stainless-code/codemap": patch
---

`export = name` now counts as a default export, so `impact` finds the callers that import it under another name.
