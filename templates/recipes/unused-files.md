---
anchor: global
category: CI / dead code / boundaries
params:
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix, for example a folder such as apps/web/ (a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 50
    description: Maximum rows to return (default 50; -1 for all)
actions:
  - type: review-for-deletion
    auto_fixable: false
    description: "No import was found. Search for the file name before deleting."
---

Code files that nothing imports.

```bash
codemap query --recipe unused-files
codemap query --recipe unused-files --params path_prefix=apps/web/
```

Left out: files that a framework loads by their place (also `instrumentation.ts` of Next.js), files that `package.json` names in `exports`, `main`, `module`, `types`, `bin` or `scripts`, files that another field of `package.json`, a `*.config.*` file or a GitHub workflow names by path, scripts of an `index.html` next to a `package.json`, tests, declaration files, `*.config.*`, stories, dot folders and `public` folders. Largest files come first.

A file can be listed although something loads it: from another HTML page, from a `.vue`, `.svelte`, `.astro` or `.mdx` file (their imports are not read, and a message says so), by a URL, through an alias that only the bundler knows, through a `import()` built from a variable, or from another tool. Treat the list as candidates. `// codemap-ignore-file unused-files` leaves a file out.

If the list is cut at `row_limit`, a message names the total.
