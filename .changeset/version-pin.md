---
"@stainless-code/codemap": patch
---

`codemap` now honours a per-project version pin. Commit one exact version in `.codemap/version` (for example `0.12.0`) and every `codemap` started in that project — CLI, `mcp`, or `serve` — runs that version, downloading the verified standalone archive once if needed. Only versions with standalone archives can be pinned. A project-local install in `node_modules` runs itself as before.
