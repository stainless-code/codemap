---
"@stainless-code/codemap": minor
---

`codemap rename` and `codemap apply rename-preview` now rename every optional member use of a namespace import — repeated `L?.fn()` calls in one function and non-call `L?.fn` access included. Namespace-member uses codemap knows but does not rename (for example `L!.fn`, `L .fn`, `wrap(L).fn`) are now listed by file and line in the apply output (`skipped_uses` with `--json`, also over MCP and HTTP) so they can be updated by hand; the exit code is unchanged. Existing indexes rebuild once on upgrade.
