---
"@stainless-code/codemap": patch
---

`call-path`, `trace`, `symbol-neighborhood` and `explore` no longer follow every path through the graph, so they finish quickly on densely connected code, also when no path exists. The path returned is the same as before. At a depth of 2 or more, `symbol-neighborhood` and `explore` now report each call neighbor once, at its nearest depth, instead of again at every longer route.
