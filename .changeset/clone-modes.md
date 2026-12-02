---
"@stainless-code/codemap": minor
---

Copy-paste detection can now match across renamed variables (`clones.mode: "renamed"`) and across changed literals (`clones.mode: "loose"`), on top of exact matching (`"strict"`, the default). Switching `clones.mode` recomputes the clone groups, so the `clones` recipe only ever shows the configured mode.
