---
"@stainless-code/codemap": patch
---

`type-ancestors` and `type-descendants` now find base classes and interfaces imported through `export *` barrels. Qualified bases work too: `extends API.Base`, and `extends NS.Base` with `import * as NS` or `export * as NS`. A name that two `export *` lines take from different declarations stays unresolved.
