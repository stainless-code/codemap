---
"@stainless-code/codemap": patch
---

`codemap affected` and the recipe `high-crap-score` are fast in projects whose files import each other in circles. They now visit every file once. In a project with 36,000 files, the query behind `affected` for a file at the centre takes 0.2 seconds instead of 6.5, with the same answer.
