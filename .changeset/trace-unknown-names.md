---
"@stainless-code/codemap": minor
---

**`codemap trace` says when a name isn't in the index.** A typo gave an empty `path` and exit code 0, as if there were no way from one function to the other. Now it is an error that names one or both, with exit code 1, also over MCP and HTTP (status 400).

```text
$ codemap trace --from saveOrder --to sendMial
{"error":"No indexed file defines \"sendMial\"."}
```

- **Between two known names without a path, `note` says what was looked for,** for example "Codemap found no path from `a` to `b` through calls with `max_depth` 10". When `impact` knows a longer way, it gives the `max_depth` to try.
- `codemap trace --help` said that `--via` is `all` by default. It is `calls`.
- `codemap --help` lists `--with-clones`, and `codemap query --help` lists `--ci`.
- The help texts say in plain words what they called "blast radius", "envelope" or "substrate".
- Over MCP and HTTP, the error of `impact` for an unknown name says when the index is outdated.
