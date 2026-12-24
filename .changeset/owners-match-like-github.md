---
"@stainless-code/codemap": patch
---

`query --group-by owner` now matches CODEOWNERS patterns like GitHub: `/apps/github` and `**/logs` include everything below the folder, `docs/*` and `docs/api/` count from the root of the repository, and `?` stands for one character.
