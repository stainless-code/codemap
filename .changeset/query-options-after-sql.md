---
"@stainless-code/codemap": patch
---

**`codemap query` reads options after the SQL too.** Before, it ignored everything after the SQL without a word. **A CI step written as `codemap query "…" --ci` was always green, whatever the query found. It now checks, so it may turn red.** The rows it reports were there before.

```bash
codemap query "SELECT file_path FROM symbols WHERE complexity > 40" --ci   # exits 1 when there are rows
```

- `--json`, `--summary`, `--changed-since` and all other options also give the same answer before and after the SQL.
- An option that `query` doesn't know is an error, wherever it stands.
- SQL without quotes is an error. `codemap query SELECT 1` worked before; write `codemap query "SELECT 1"`.
- `--save-baseline` and `--baseline` no longer take the SQL after them for the name of the baseline. A name can't contain spaces, so `--save-baseline="a b"` is an error.
- SQL that starts with a `--` comment line still works. After a separate `--`, nothing is read as an option.

**`codemap rename` and `codemap apply` no longer skip an option without its value.** In `codemap rename a b --params --yes`, for example with an empty shell variable, `--params` was ignored and the files were changed without it. The same happened with `--max-passes`. Now it is an error and no file changes. `codemap rename` also names an option that it doesn't know, instead of taking it for a name, and shows its help wherever `--help` stands.
