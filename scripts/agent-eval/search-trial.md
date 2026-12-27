# Trial: does `codemap search` help real agents?

Written and committed before the first run. The tasks and their right answers are in [`search-trial.json`](search-trial.json), the script is `search-trial.ts`.

## Set-up

- 10 tasks on excalidraw, nest and vite at pinned commits. Each needs a text found and something done with the place. The answers were checked by hand with `rg` and by reading the code. No task repeats one of the [20 questions](../search-questions.json), and `search` was never tried on vite before.
- 3 arms, 3 runs of each task: 90 sessions of `claude -p` with `claude-sonnet-5-6`, two at once, arms in turn.

| Arm | Set-up                                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| a   | Codemap of this branch: `codemap agents install --agent claude-code --mcp`, with the texts below                                               |
| b   | no code tool                                                                                                                                   |
| c   | CodeGraph 1.6.7 as it installs itself: `codegraph install --target=claude --yes --init`, with its MCP server, `CLAUDE.md` part and prompt hook |

- Every arm has Bash (with `rg`), Read, Grep, Glob, Skill and ToolSearch, its own clones and its own `PATH`. No arm sees another tool or the settings of the machine. No subagents, no web.
- Today's agent texts send agents to `rg` for text. Arm a gets the texts that would ship if the limits hold:
  - Server instructions, first tool line: "Where does a text occur (a message, setting, storage key, class or comment), and in which function: `search`, the first way to find text." The sentence "For logic, strings and comments, search or read the files" goes.
  - Skill: "For a text in strings, comments, docs or config, start with `codemap search '<text>'`. It reads every file and names the function around each hit." The line "Search the files for text in strings, comments, docs and config" goes.

## How an answer is judged

The agent ends with a JSON block of lists. The function `judge` compares it with the right answer and never gets the arm. In `search-trial.json` each expected item is a list of the spellings that count, and `allowed` holds items that are neither asked for nor wrong.

- **Right:** every expected item is there and nothing else.
- **Wrong claim:** an item that isn't in the right answer.
- No JSON, or more than 10 minutes: not right.
- Items the script doesn't know are listed without their arm and read by hand. One that names the same place in another way is added as a spelling, one that is true but not asked for as allowed. Both count for all arms.

Also counted: characters of all tool results and hook texts, tool calls, time, and the cost Claude Code reports.

## Limits

1. The agent texts recommend `search` as the first way to find text only if arm a has at least as many right answers as arm b **and** reads fewer characters (median and sum).
2. 30 runs per arm are few. A gap of fewer than 5 right answers is noise. So is a gap in characters if a leads in fewer than 8 of the 10 tasks.
