---
"@stainless-code/codemap": minor
---

**Breaking:** a count of what was not measured is `null` instead of `0`, and a badge says how many rows there are instead of judging them. "Not measured" is the same decision that makes a gate fail: no coverage is loaded, there is no Git history, copied-code detection is off, and so on. The message that says why is unchanged, and a real 0 stays 0.

| Command                             | Before                                          | Now                                                   |
| ----------------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| `--summary --json`, not measured    | `{"count":0}`                                   | `{"count":null}`                                      |
| `--summary`, not measured           | `count: 0`                                      | `count: not measured`                                 |
| `--format badge`                    | `codemap: 2 issues`, `codemap: clean`           | `codemap: 2 found`, `codemap: 0 found`                |
| `--format badge`, not measured      | `codemap: clean`                                | `codemap: not measured`                               |
| `--format badge --badge-style json` | `schema`, `label`, `message`, `count`, `status` | `schemaVersion`, `label`, `message`, `color`, `count` |

- With `--group-by`, the counts of `--summary` are `null` too.
- `--baseline`, with or without `--summary`, prints `not measured` instead of `0 rows` and "no diff", with `current_row_count`, `added` and `removed` as `null` in JSON. `--save-baseline` and `save_baseline` refuse an answer that was not measured. Save a baseline again if coverage was missing when you saved it.
- The badge counts every row, like `--summary`. It left out rows without a file path, so `index-summary` was `clean`.
- The JSON badge has the format of a shields.io endpoint badge, plus `count`. It has no `status` any more: test `jq -e '.count == 0'` instead of `.status == "pass"`, or write a gate. `count` is `null` when not measured, so that test fails then.
- MCP and HTTP answer the same with `summary`, `baseline` and `format: "badge"`.
- `save_baseline` over MCP and HTTP takes `params` with a recipe, and uses their defaults.
