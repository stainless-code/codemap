---
topic: troubleshooting
when: Use when results look stale or a file or symbol is missing.
---

## Troubleshooting

| Problem                    | Solution                                                                                                                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stale results after rebase | Run **`codemap --full`** (see **`npx @stainless-code/codemap`** / **`pnpm dlx`** / … above if needed)                                                                                                                                                      |
| Missing file in results    | Check exclude / include globs in **`<state-dir>/config.{ts,js,json}`** (default `.codemap/config.*`) or **`codemap --help`** defaults. In a folder called `build`, `dist` or `vendor`, only files that Git tracks are indexed: run `git add` for a new one |
| `resolved_path` is NULL    | Import is an external package (not in project)                                                                                                                                                                                                             |
| Symbol not found           | File may be excluded; verify with **`SELECT path FROM files WHERE path LIKE '%name%'`**                                                                                                                                                                    |
