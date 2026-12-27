---
topic: gates
when: Use when a project has no gates yet, or the user wants a check that a change makes nothing worse.
---

**Gates (`codemap gate`)** — recipes or SQL with a limit, from `gates` in the project's config. No config, no gates: Codemap has none of its own.

**Gates to start with:** `codemap gate --init` shows them, `codemap gate --init --write` adds them to `.codemap/config.json`. With `--json` you get `{config_file, can_write, written, add: [{asks, gate}], skipped: [{name, reason}]}`.

- **New import cycles** (`circular-imports`, `error`): Which import cycles are new, or have a file that was in none before?
- **New complex functions** (`functions-by-cognitive-complexity`, `warning`): Which functions have a cognitive complexity of 25 or more now and hadn't before?

**Offer it, don't do it.** Which findings may fail a run is the user's decision.

- **When:** the user asks how to keep something from getting worse, or sets up CI or the Codemap Action, and `codemap gate` says that no gates are configured. Not in the middle of other work.
- **How:** run `codemap gate --init --json`, show what each gate `asks` and its level, and name what to leave out: cycles when ESLint runs `import/no-cycle`, complexity when Sonar checks it. Run `--write` only after a yes, then delete what the user doesn't want.
- **`can_write: false`:** the config is code. Add the `gate` objects of `add` to its `gates` yourself, also only after a yes.

**Then:** `codemap gate --base origin/main` tries them. They count once the config is on the base branch. Arguments and result of the `gate` tool: `codemap skill tools`.
