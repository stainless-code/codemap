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

## Result, 27 December 2026

90 of 90 sessions ended with an answer, in 9 minutes. Claude Code 2.1.358. The logs show the right server connected in each session, no other Codemap, no file outside the clones and no refused call.

|                         | a: Codemap | b: normal tools | c: CodeGraph |
| ----------------------- | ---------- | --------------- | ------------ |
| Right answers, of 30    | 30         | 30              | 30           |
| Wrong claims            | 0          | 0               | 0            |
| Characters read, median | 9,029      | 13,327          | 29,378       |
| Characters read, all    | 370,310    | 450,970         | 919,969      |
| Calls, median           | 5          | 5               | 4            |
| Seconds, median         | 11         | 12              | 12           |
| US dollars, all         | 1.76       | 1.74            | 2.33         |

Right answers of 3, and the median of the characters:

| Task                      | a         | b         | c         |
| ------------------------- | --------- | --------- | --------- |
| vite-lock                 | 3; 19,298 | 3; 17,148 | 3; 48,452 |
| vite-hosts-variable       | 3; 12,393 | 3; 10,592 | 3; 42,694 |
| vite-env-prefix           | 3; 4,524  | 3; 10,666 | 3; 40,252 |
| nest-export               | 3; 7,994  | 3; 8,859  | 3; 18,901 |
| nest-event-handler        | 3; 12,825 | 3; 13,500 | 3; 23,533 |
| nest-duplicate-route      | 3; 6,873  | 3; 40,716 | 3; 36,881 |
| excalidraw-flags          | 3; 6,969  | 3; 4,045  | 3; 15,904 |
| excalidraw-state-entry    | 3; 17,434 | 3; 18,646 | 3; 26,963 |
| excalidraw-dead-texts     | 3; 5,246  | 3; 3,356  | 3; 14,235 |
| excalidraw-clipboard-text | 3; 26,280 | 3; 13,254 | 3; 24,247 |

**One answer was corrected after the run.** In `excalidraw-state-entry` all 9 sessions also named `TopErrorBoundary#componentDidCatch`, which copies every storage entry, and `#errorSplash`, which clears them. Both are true and were missing here, so they are now allowed. Before that each arm had 27 right answers and 6 wrong claims.

**Limit 1 holds by its letter, limit 2 says it is noise.** Arm a has as many right answers as b and reads fewer characters. But it leads in 5 of 10 tasks, not 8, and without `nest-duplicate-route` the sums are 323,891 and 330,890. If the runs of each task are shuffled between a and b, a gap of this size comes up in 13 % of the cases. So the trial doesn't show that `search` should be the first way to find text, and the texts of arm a were not adopted. The agent texts now say: `search` when you need the function around the hit next, your own search for the lines alone.

What the logs say about `search`:

- Agents used it in 14 of 30 sessions, although the texts call it the first way. Claude Code loads its tools only after a search for them, and Grep is there at once.
- 28 of 32 calls had `limit: -1`, so the short answer for many hits was hardly ever used. Two of them read 23,792 characters each.
- `search` and `impact` together did best where one hit leads to a caller: `vite-env-prefix`, `nest-duplicate-route`.

**Not covered:** other models and hosts, larger projects, harder tasks (everybody got everything right, so the trial can't tell who finds more), and the characters of tool descriptions, which only the cost contains.
