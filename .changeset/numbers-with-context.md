---
"@stainless-code/codemap": minor
---

A measured number now comes with its context. For every recipe that measures something, `--position` adds where the number stands in this project, and `--base <ref>` what it was at the merge base:

```bash
codemap query --recipe large-functions --position --base main --changed-since main --json
```

```json
[
  {
    "name": "handler",
    "file_path": "src/booking.ts",
    "body_line_count": 240,
    "measured": "body_line_count",
    "position_pct": 99.2,
    "compared_with": "2431 functions outside tests",
    "base_value": 200
  }
]
```

- `position_pct` is the share of comparable things with a smaller value, rounded down. Tests and other code are compared apart, and your limits don't change what is compared. With fewer than 20 things it is `null`.
- `base_value` is `null` when the thing wasn't there. `--base` is refused for recipes that read coverage or Git history, and when the merge base has other settings.
- MCP and HTTP: `position: true` and `base: "<ref>"` on `query_recipe`.
- `codemap query --print-sql <id> --position` prints the calculation, ready to run.
- Your own recipes get both with a `measure:` block in their Markdown file. Each parameter then says `no_limit: <value>` or `changes_value: true`; without one of them the recipe doesn't load.

It works for `churn-complexity`, `exports-by-coverage`, `fan-in`, `fan-out`, `files-by-coverage`, `files-by-duplicated-tokens`, `files-largest`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score`. Without the flags, nothing changes.
