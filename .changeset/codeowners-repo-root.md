---
"@stainless-code/codemap": patch
---

`--group-by owner` now also reads CODEOWNERS at the root of the repository when the project folder has none, matching its patterns against repository-relative paths. The project's own file still wins, and the error when there is none now lists every place that was looked at.
