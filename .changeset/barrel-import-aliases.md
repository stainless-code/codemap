---
"@stainless-code/codemap": patch
---

Resolve star exports through relayed default imports and speed up indexing wide barrels. Refresh module resolution on full rebuilds so deleted targets can fall back to directory indexes. Dead-code recipes now distinguish import tokens from function reads on the same line.
