---
topic: baselines
when: Use when comparing the code with an earlier state, a commit or a saved baseline.
---

**Which command compares what:**

- What does this change do, and who uses what it touches? `codemap changes --base <ref>`.
- Which rows of a query or recipe weren't there at a commit, and are they over a limit? A gate with `"scope": "introduced"` and `codemap gate --base <ref> --json` (see `codemap skill gates`). It lists added rows only. The rows of a file that Git calls renamed stay old.
- Which rows came **and went** since a moment that is no commit? A saved baseline.

**Saved baselines:** save before you start, compare later with the same SQL or recipe:

```bash
codemap query --save-baseline=before-files "SELECT path FROM files"
codemap query --json --baseline=before-files "SELECT path FROM files"   # {baseline, current_row_count, added, removed}
codemap query --save-baseline=before --recipe deprecated-symbols
codemap query --json --summary --baseline=before --recipe deprecated-symbols   # added and removed are counts
```

`null` for `added` means that something the query needs is missing, never that nothing was added. In a script use `jq -e '.added == 0'`, which also fails then. MCP/HTTP: `save_baseline`, then `query` or `query_recipe` with `baseline`; `list_baselines`; `drop_baseline`. Flags: `codemap skill recipes`.

Rows of a comparison have no `signal_id`. To cite one in a report, cite the row of the recipe behind it (`codemap skill citations`).
