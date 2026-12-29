---
"@stainless-code/codemap": patch
---

**An update that you stop halfway no longer blocks the next question.** The first run after an update of Codemap may build the index again. If that run was stopped, `impact`, `explore` and `query` failed with `no such table: files` until you ran `codemap` once. Now the next question builds the index.
