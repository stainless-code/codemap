# Citation check

1. Copy `fixtures/minimal` to a fresh directory and run `codemap agents init` there.
2. Run a real agent in that copy with `scripts/agent-eval/citation-task.md` as the task.
3. Run `bun scripts/agent-eval/check-citations.ts <copy-dir>`: exit 0 passes, exit 1 fails.
   Real agents do not run in CI; `test:agent-eval` checks the script on scripted projects.
