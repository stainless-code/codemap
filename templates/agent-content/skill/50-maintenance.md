---
topic: maintenance
when: Use when re-indexing, checking freshness, or enabling full-text search.
---

## Maintenance

From the **[@stainless-code/codemap](https://www.npmjs.com/package/@stainless-code/codemap)** CLI (see the **codemap** rule for **`npx` / `pnpm dlx` / `yarn dlx` / `bunx`** invocations):

```bash
# Targeted — re-index only specific files you just modified
codemap --files path/to/file.tsx path/to/other.ts

# Incremental — auto-detects changes via git
codemap

# Full rebuild — after rebase, branch switch, or stale index
codemap --full

# Check index freshness (index-level — HEAD drift, pending sync, disk-ahead)
codemap context --compact | jq '.index_freshness'

# Per-file staleness (content_hash drift; includes rejected paths with reason)
codemap validate --json
```

**Prefer `--files`** when you know which files you changed — it skips git diff and filesystem scanning for the rest of the tree. Deleted files passed to `--files` are auto-removed from the index. Paths may be project-relative, repository-relative, or absolute inside the project; paths of other packages are skipped with one summary line, a path that looks like a file of this project but does not exist warns individually, and when no path belongs to the project the run indexes nothing, says so in one sentence, and exits 0 — a commit that only touches other packages must not fail a package hook.

Same flags as **`npx @stainless-code/codemap`**, **`pnpm dlx @stainless-code/codemap`**, etc. **`codemap --root /path/to/project`** indexes another working tree.

**Full-text search (opt-in):** pass **`--with-fts`** to an index run (it lasts until `fts5` changes in the config), or set **`fts5: true`** in `.codemap/config.ts` — populates the `source_fts` virtual table for `show --query` / `snippet --query` / MCP `show` / `snippet` when `with_fts: true`. Default OFF on index runs; enable when you need FTS-backed field search.
