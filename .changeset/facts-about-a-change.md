---
"@stainless-code/codemap": minor
---

`codemap changes` describes a change in numbers, for whoever reviews or continues it:

```bash
codemap changes --base main
```

For each function, method, class, component, type and constant that was added, changed, removed or moved since the merge base, it says where it is used and how many of those files the change doesn't touch, how long and complex it was and is, where that stands in the project, which test uses or reaches it, and which package entries export it. It also names exports that packages gained or lost, removed exports that are still imported, new import cycles, and what Codemap can't know about the change.

- What only the change itself uses gets one short line at the end.
- No grades and no advice. The list is ordered by measured values, cut at `--limit` (default 30), and says how much it left out.
- Markdown by default, `--json` for every place of use.
- Names from the code are always printed as code, so a file or branch name can't put links, images or mentions into the comment. `codemap gate --format markdown` and `codemap pr-comment` do the same now.
- MCP and HTTP: the tool `changes`. GitHub Action: `mode: changes`, with `pr-comment: true` as a comment on the pull request.
