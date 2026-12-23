---
"@stainless-code/codemap": patch
---

`impact` no longer leaves out callers that share a name, so it can list many more matches than before:

- Two files with a function `run`, or with top-level calls (`<module>`), are now separate matches. Each is followed only in its own file.
- With `--in`, or when several files define the name, importers in other files are listed too, also under an import alias or `ns.name()`.
- Caller matches carry `line_start`, which tells apart two methods with one name in one file.

`call-path` and `trace` no longer join two functions in different files that share a name into one path.
