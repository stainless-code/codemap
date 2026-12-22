# Citation check

1. Put this checkout's `codemap` on `PATH` (no release has `verify` yet): a two-line `#!/bin/sh` script with `exec bun <checkout>/src/index.ts "$@"`.
2. Copy `fixtures/minimal` to a fresh directory and wire your agent there: `codemap agents init --agent claude-code` (a bare run writes only `.agents/`).
3. Run a real agent in that copy with `scripts/agent-eval/citation-task.md`, then run `bun scripts/agent-eval/check-citations.ts <copy-dir>` (exit 0 passes, exit 1 fails).
   Real agents do not run in CI. Three real runs with Haiku 5.5 gave 1 pass and 2 fails; follow-up is #480.
