---
"@stainless-code/codemap": patch
---

`codemap deprecated` now says how much each deprecated thing is still used: calls, components, types and constants, most used first. `uses` is `0` only when nothing was found (`reason: unused`), and empty or partial when it can't be known: members of classes, interfaces and types (interface and type members are listed now), and names behind an unresolved import, `require()` or `import()`. `--params places=true` lists every use with the function and component around it. It replaces `components-touching-deprecated`; `text-in-deprecated-functions` is removed. Rows no longer carry `evidence_json`, parameters are no longer listed, and there is no 50-row limit. `codemap audit` compares the same list, so save a `deprecated` baseline again. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.
