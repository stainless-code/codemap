---
"@stainless-code/codemap": patch
---

`export = name` now counts as a default export, so `impact` finds the callers that import it under another name, also through `import * as ns`, `const x = require(…)` and `import x = require(…)`.
