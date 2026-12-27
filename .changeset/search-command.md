---
"@stainless-code/codemap": minor
---

**`codemap search <text>` finds a text in all your files and says which function each line is in.** For an error message, an environment variable, a storage key or a CSS class.

```text
$ codemap search 'Cannot ${'
4 lines in 3 files contain "Cannot ${".
code
packages/core/router/router-explorer.ts
  applyHostFilter  360-447  in RouterExplorer
    442: () => new NotFoundException(`Cannot ${method} ${url}`),
...
```

- It reads the files as they are now, also the ones that aren't in the index: `.env`, `.vue`, `.html`. It needs no index and no setup.
- Code comes first, then tests, then other files. The first line always has the full number. Of more than 50 hits you see a short choice, and what is missing is counted per folder. What wasn't searched, such as binary files or a submodule, is in one line at the end.
- The function is the innermost one with a name, also when it is returned or passed on. Compared with the TypeScript compiler, 99.8 % of 4,059 hits in vite have the right one. `outer > inner` means that `inner` has no row of its own in the index: ask `codemap impact` for `outer`.
- `--regex`, `-i`, `-w`, `--in <path>`, `--only code|tests|other`, `-C <N>`, `--limit <N>` and `--json` do what you expect. A regular expression that never ends is stopped after a second, and the file is named.
- A search in n8n (40,000 files) takes 0.5 to 1.3 seconds. [The guide](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/search.mdx) says what it doesn't find.
