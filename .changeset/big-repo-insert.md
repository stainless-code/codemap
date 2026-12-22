---
"@stainless-code/codemap": patch
---

Index large repositories much faster. A full index looked through every symbol stored so far for each JSDoc tag and each decorator, so the time grew with the square of the repository size: 2,000 files with JSDoc took 44 seconds to store and now take half a second. With `fts5` on, storing the text of each file had the same problem.
