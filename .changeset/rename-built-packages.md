---
"@stainless-code/codemap": patch
---

`codemap rename` now also lists imports of your own workspace packages when they lead to a build (`./dist/index.js`) or to a copy in `node_modules`. Only the definition was renamed, and the imports were left alone without a word. This covers named and namespace imports, re-exports, `require`, `await import` and mocks.

A running server now sees a new or renamed workspace package when it plans a query.
