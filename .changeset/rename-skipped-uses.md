---
"@stainless-code/codemap": minor
---

`codemap rename` and `codemap apply rename-preview` now rename every optional member use of a namespace import, including repeated `L?.fn()` calls in one function and `L?.fn` without a call. Possible uses they leave alone (`L!.fn`, `L .fn`, `wrap(L).fn`) are listed by file and line, as `skipped_uses` with `--json`, MCP and HTTP. The exit code does not change. An existing index rebuilds once.
