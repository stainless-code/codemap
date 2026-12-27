---
"@stainless-code/codemap": patch
---

**An update after many changed files reads less of the Git history.** With more than 30 changed files (200 with `churn.lines`), codemap asks Git only for the folders that hold them. In n8n, with 100 changed files in one package, Git needs 0.5 instead of 2.3 seconds for it and prints 5 instead of 24 MB. The churn numbers stay the same.

In projects whose tsconfig files reference many others, the list of references is read once, not again for every file.
