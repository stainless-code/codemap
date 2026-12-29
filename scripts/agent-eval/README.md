# Citation check

1. Put this checkout's `codemap` on `PATH` (no release has `verify` yet): a two-line `#!/bin/sh` script with `exec bun <checkout>/src/index.ts "$@"`.
2. Copy `fixtures/minimal` to a fresh directory and wire your agent there: `codemap agents install --agent claude-code`.
3. Run a real agent in that copy with `scripts/agent-eval/citation-task.md`, then run `bun scripts/agent-eval/check-citations.ts <copy-dir>` (exit 0 passes, exit 1 fails).
   Real agents do not run in CI. Three real runs with Haiku 5.5 gave 1 pass and 2 fails; follow-up is #480.

# Trial of `search`

`search-trial.ts` asks real agents ten tasks with Codemap, without it and with CodeGraph. The rules and the last result: [`search-trial.md`](search-trial.md).

`understand-trial.ts` asks 27 questions about how a project works, with a prototype that ranks functions, without a tool and with CodeGraph. The rules: [`understand-trial.md`](understand-trial.md).

`change-trial.ts` has agents change code and counts what they forget, with a prototype that checks their change, without it and with a plain reminder. The rules: [`change-trial.md`](change-trial.md).
