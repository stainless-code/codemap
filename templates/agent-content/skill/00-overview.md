---
name: codemap
description: Ask questions about the structure of a codebase, from an index in SQLite. Use when exploring code, finding symbols, tracing dependencies, or auditing a project indexed by Codemap.
topic: overview
when: Start here for query commands, the output contract, customising the skill, and writing reports from results.
---

# Codemap

Ask questions about the structure of a codebase, from an index in SQLite. Use when exploring code, finding symbols, tracing dependencies, or auditing a project indexed by **Codemap**.

Examples below use **placeholders** (`'...'`, `getConfig`, `~/lib/api`) — the shipped content is project-agnostic. To customise, write your own rule or skill beside `.agents/skills/codemap/SKILL.md` (e.g. `.agents/rules/my-team-conventions.md`); this text refreshes on `bun update @stainless-code/codemap`.

## Running queries

```bash
codemap query --json "<SQL>"            # JSON array (default for agents)
codemap query "<SQL>"                   # console.table (terminal-friendly)
codemap --root /path/to/project ...     # or CODEMAP_ROOT — index another tree
```

From a subfolder, `codemap` answers from the project around it and names it on stderr. Paths in answers count from the project. Paths you pass count from your current folder, and a path copied from an answer works too, unless your folder has one of the same name: then run it from the project's folder. `--root .` answers from the current folder alone. An index left behind in a subfolder is no longer used when a folder above has one, and can be deleted. A package with a config in its own `.codemap/` is a project of its own.

If `codemap` isn't on `PATH`: `npx @stainless-code/codemap`, `pnpm dlx @stainless-code/codemap`, `yarn dlx @stainless-code/codemap`, or `bunx @stainless-code/codemap` — same flags everywhere.

## Query output contract

- **Success (default)** → `--json` / `--format json` prints a JSON **array of row objects** to stdout.
- **Composed shapes** → `--summary` → `{"count": N}`; `--group-by` → `{"group_by": "<mode>", "groups": [...]}`; `--baseline` → diff envelope `{baseline, current_row_count, added, removed}` (flags: `codemap skill recipes`).
- **Failure** → stdout is a single `{"error": "<message>"}` and exit code is 1. Covers invalid SQL, database open errors, and bootstrap failures (config load, resolver setup) — not just SQL runtime errors. The CLI sets `process.exitCode` instead of `process.exit`, so piped stdout is not cut off.
- **No row cap.** Add `LIMIT` (and `ORDER BY`) in SQL when you need bounded output.
- When you write findings down for someone else (review, PR comment, report), **cite each one** with its `signal_id` and check it with `codemap verify` first: `codemap skill citations`. Save the surface with the query that made the finding (`codemap query --surface .codemap/surfaces/review.json ...`) — never redirect `--json` output or hand-write a surface file — and put each finding's `[codemap:sig_...]` token next to its claim in the report itself; naming files without tokens cites nothing.
- When answering structural questions from the index, **ground the answer in the query rows** — do not invent or silently drop rows. Use `--json` for large or multi-column results.
