---
"@stainless-code/codemap": patch
---

Faster on big repositories, with the same results. The numbers are from one with 19,000 files:

- `codemap rename` and the recipe `rename-preview` no longer read every import and every resolved reference. For 200 random names the recipe took up to 43 seconds and now at most 0.2 seconds, half of them under 3 milliseconds. A name that thousands of files import (`URI`) did not finish within minutes and now takes about a second.
- The recipe `type-descendants` for a very common base class takes 0.6 seconds instead of 15.
- Resolving `extends` and `implements` while indexing takes a quarter of the time: 2 instead of 8 seconds of a full index.
