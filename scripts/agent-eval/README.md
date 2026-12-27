# Citation check

Checks that a real agent cites its findings, with tasks that don't mention citations. Real agents do not run in CI.

1. Put this checkout's `codemap` on `PATH`: a two-line `#!/bin/sh` script with `exec bun <checkout>/src/index.ts "$@"`.
2. Copy the project of the task to a fresh directory and wire your agent there: `codemap agents init --agent claude-code` (a bare run writes only `.agents/`).

   | Task                          | Project                                                                                     |
   | ----------------------------- | ------------------------------------------------------------------------------------------- |
   | `citation-task.md`            | `fixtures/minimal`                                                                          |
   | `citation-task-deprecated.md` | [honojs/hono](https://github.com/honojs/hono) at `e5918fd32b515eae9fdc6660b2213e301ff51aaf` |

3. Run a real agent in that copy with the task, then run `bun scripts/agent-eval/check-citations.ts <copy-dir>` (exit 0 passes, exit 1 fails).

The trial of [#480](https://github.com/stainless-code/codemap/issues/480), December 2026, with Haiku 5.5. Passed runs:

| Text in the agent's `SKILL.md`              | `citation-task.md` | `citation-task-deprecated.md` |
| ------------------------------------------- | ------------------ | ----------------------------- |
| No word about reports                       | 4 of 5             | 0 of 5                        |
| "Before a report, read the citations topic" | not run            | 2 of 5                        |
| The commands and the form of the id, as now | 5 of 5             | 10 of 10                      |

A pass says that the ids are in the report and that their rows still exist. It doesn't say that the sentence next to an id is right: the reports with wrong sentences passed too.
