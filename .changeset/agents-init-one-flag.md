---
"@stainless-code/codemap": minor
---

**`agents init` has one flag to choose tools, and three leftovers are gone.**

| Removed                                        | Use now                                                   |
| ---------------------------------------------- | --------------------------------------------------------- |
| `codemap agents init --targets <ids>`          | `--agent <ids>`, with the same ids                        |
| Amazon Q in `codemap agents init`              | nothing: Amazon ends the Amazon Q editor plugins          |
| `--watch` of `codemap mcp` and `codemap serve` | nothing: the watcher is on by default, `--no-watch` stays |
| `mode: aggregate` of the GitHub Action         | nothing: it was reserved and always failed                |

- **Your MCP config keeps working.** Configs written until now start codemap with `--watch`. The server starts as before and asks you to delete the flag. `codemap agents init --mcp --write` does it for you. If you set `CODEMAP_WATCH=0`, that now counts even next to `--watch`.
- **Your files in `.amazonq/` stay.** Codemap no longer writes or updates them.
- Codemap no longer warns about skill and rule files from before 0.6, which have no version stamp. `codemap agents init --force` still replaces them.
