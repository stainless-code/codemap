---
"@stainless-code/codemap": patch
---

**The gate "New import cycles" fails only for new cycles.** Before, it also failed when a file joined a cycle that was there before, and in a project with a large old cycle that is almost every new file near it. Now such a file passes, and the answer names it: "1 file joined an old import cycle (2 files before, 3 now): src/c.ts". It stands in the terminal, in all formats, in the comment of the GitHub Action, and with `--json` in `grown_cycles`.

- **A cycle is new** when no two of its files were in one cycle together before.
- **Two old cycles that become one** count as a new one. Before, they counted only when another file came with them.
- **`codemap changes`** uses the same rule. Its `import_cycles` has only new cycles, and `grown_cycles` the old ones with more files.
- **The gate doesn't see** a new way inside an old cycle, such as a new file and a file of that cycle that import each other.

This goes for every gate on `circular-imports` with the scope `introduced`. For copied code nothing changes: a new copy in an old group still counts.
