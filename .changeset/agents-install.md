---
"@stainless-code/codemap": minor
---

**`codemap agents install` replaces `codemap agents init`, and two other leftovers are gone.** It writes one small skill instead of rules, mirrors and sections for nine tools. `agents status` says whether it is up to date, and `agents uninstall` takes it out again, byte for byte.

In each project where you ran `agents init`, run `codemap agents uninstall` first. It removes what 0.12 to 0.15 wrote, and keeps and names what you changed. Then:

| Before                                                  | Now                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------- |
| `codemap agents init`                                   | `codemap agents install`                                         |
| `codemap agents init --force`                           | `codemap agents install`                                         |
| `codemap agents init --interactive`                     | `codemap agents install --detect`                                |
| `codemap agents init --detect --mcp --write`            | `codemap agents install --detect --mcp`                          |
| `codemap agents init --agent claude-code --mcp --write` | `codemap agents install --agent claude-code --mcp`               |
| `codemap agents init --targets <ids>`                   | `codemap agents install --agent <ids>`                           |
| `codemap agents init --mcp`                             | `codemap agents install --detect --mcp --print`                  |
| `codemap agents init --dir <project>`                   | `codemap --root <project> agents install`                        |
| `--all`                                                 | nothing: `--detect`, or name the tools with `--agent`            |
| `--mcp-invocation global`                               | nothing: a project without a `package.json` gets plain `codemap` |
| `--link-mode`                                           | nothing: there are no copies of rules any more                   |
| `--agent windsurf`, `continue`, `cline`, and Amazon Q   | `--dir <skills folder of the tool>`, and its MCP entry by hand   |
| `--watch` of `codemap mcp` and `codemap serve`          | nothing: the watcher is on by default, `--no-watch` stays        |
| `mode: aggregate` of the GitHub Action                  | nothing: it was reserved and always failed                       |

- **Claude Code doesn't read `.agents/skills`.** A plain `codemap agents install` says so when Claude Code is set up in the project. `--detect` and `--agent claude-code` write to `.claude/skills`.
- **GitHub Copilot's MCP entry goes to `.mcp.json`** instead of `.vscode/mcp.json`, as its docs say now.
- **Codemap no longer adds `mcp__codemap__*` to the permissions of Claude Code.** Claude Code asks you the first time.
- **Your MCP config keeps working.** Configs written until now start codemap with `--watch`. The server starts as before and asks you to delete the flag. If you set `CODEMAP_WATCH=0`, that now counts even next to `--watch`.
- `codemap` no longer warns at the start about old skill and rule files. `codemap agents status` names them.
