# Coding agents: `codemap agents install`

**Doc index:** [README.md](./README.md). **Package layout:** [packaging.md](./packaging.md) (`templates/` on npm). **CLI layering:** [architecture.md § Key Files](./architecture.md#key-files).

## What it does

One small skill file tells an agent when Codemap helps and to run `codemap skill`. The long text comes from the installed Codemap, so a package update refreshes it and the file on disk stays the same.

| Source in `templates/` | Role                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **`starter-skill.md`** | What `codemap agents install` writes into the project                                                                          |
| **`agent-content/`**   | What **`codemap skill`** (index, topic, `--full`), **`codemap rule`**, **`codemap://skill...`** and **`codemap://rule`** serve |

**Maintenance:**

- **Code, schema, recipe changes** flow into the served skill by themselves, through the `*.gen.md` renderers in `src/application/agent-content.ts`.
- **Hand-written text** lives once, in the topic file under `templates/agent-content/skill/*.md`. Each file's frontmatter declares its `topic` id and its `when` line for the index; a new topic needs only a new file that declares both.
- **A change of `starter-skill.md`** makes `codemap agents status` report every installed copy as out of date, so change it only when the way to call Codemap changes.

This repository has the skill in [`.agents/`](../.agents/) too, written by `bun src/index.ts agents install`. Its rule `.agents/rules/codemap.md` and its MCP entries, which run from source, are its own.

**Query examples** in the served rule and skill lead with **`codemap query --json`** (agents and automation). Omit **`--json`** when you want **`console.table`** in a terminal, see [README.md § CLI](../README.md#cli).

## Commands

```bash
codemap agents install                          # the skill, into .agents/skills
codemap agents install --detect --mcp           # also for each tool set up here, with its MCP entry
codemap agents install --agent claude-code,cursor
codemap agents install --dir ~/.claude/skills   # one skills folder, here the one of the user account
codemap agents install --detect --mcp --print   # show the MCP entries, write nothing
codemap agents status
codemap agents uninstall
```

- **`install`** without flags writes one file to `.agents/skills` and names each tool set up here that doesn't read it. Run it again to update.
- **`--detect`** writes to `.agents/skills`, and for each tool that is set up in the project. **`--agent <ids>`** writes only for the named tools. **`--dir <folder>`** writes only into that skills folder; it is the only way to a folder outside the project.
- **`--mcp`** adds the MCP entry for the tools of `--detect` or `--agent`. An entry in a TOML file is shown, never written.
- **`status`** shows each file as up to date, out of date, changed or missing, the command that writes it again, and the version of Codemap that wrote last. It also names what an old `agents init` left, and what has no receipt. It exits 1 unless everything is there and up to date. An MCP entry that was never Codemap's is named and doesn't count.
- **`uninstall`** removes what the receipt names, and what `agents init` of 0.12 to 0.15 wrote. It exits 1 when something stays.

Nothing asks a question, so all of it runs in scripts.

### Rules for other people's files

- A file, section or MCP entry that Codemap didn't write is kept and named. So is one that changed since Codemap wrote it.
- In a file with other content only Codemap's part changes. Every other byte stays: comments, indents, line ends, a byte order mark. `uninstall` gives back the file as it was.
- Nothing is read or written through a link that leads out of the project.
- `uninstall` also removes the folders it leaves empty.

### Receipt

`<skills folder>/codemap/.codemap-managed` is JSON. For each file it holds the SHA-256 of Codemap's own part, with line ends evened out, because Git may change them on checkout. `created` says that the whole file, or the `mcpServers` map in it, wasn't there before.

```json
{
  "tool": "codemap",
  "version": "0.16.0",
  "wrote": {
    "SKILL.md": { "sha256": "…", "created": "file" },
    ".mcp.json": { "sha256": "…", "created": "map" }
  }
}
```

A file and its receipt change together: when one of the two writes fails, both stay as they were. When the receipt is lost, `install` writes it again for each part that is exactly what it would write. It can't know any more whether the `mcpServers` map in a file of yours was there before, so that map stays, empty.

Only names from the table of tools are followed. A receipt that names another file can't make Codemap touch it.

## Tools

One row per tool in `AGENT_TOOLS` (`src/application/agents-tools.ts`). Read in the tools' own docs on 27 December 2026:

| `--agent`     | Skill goes to                                 | `--detect` looks for              | MCP entry                               | Docs                                                            |
| ------------- | --------------------------------------------- | --------------------------------- | --------------------------------------- | --------------------------------------------------------------- |
| `claude-code` | `.claude/skills`; it doesn't read `.agents/`  | `.claude`, `CLAUDE.md`            | `.mcp.json`                             | [skills][claude-skills], [memory][claude-memory], [MCP][cc-mcp] |
| `cursor`      | `.agents/skills`                              | `.cursor`                         | `.cursor/mcp.json`                      | [skills][cursor-skills], [MCP][cursor-mcp]                      |
| `copilot`     | `.agents/skills`                              | `.github/copilot-instructions.md` | `.mcp.json`                             | [skills][copilot-skills], [MCP][copilot-mcp]                    |
| `gemini`      | `.agents/skills`                              | `.gemini`, `GEMINI.md`            | `.gemini/settings.json`                 | [skills][gemini-skills], [MCP][gemini-mcp]                      |
| `codex`       | `.agents/skills`                              | `.codex`                          | `.codex/config.toml`, shown not written | [skills][codex-skills], [MCP][codex-mcp]                        |
| `agents-md`   | `.agents/skills`, and one line in `AGENTS.md` | never                             | none                                    | [agents.md](https://agents.md), for tools that read no skills   |

[OpenCode](https://opencode.ai/docs/skills), [Zed](https://zed.dev/docs/ai/skills), [goose](https://block.github.io/goose/docs/guides/context-engineering/using-skills), [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/skills.md) and [Devin Desktop](https://docs.devin.ai/desktop/devin-local/customizations), once Windsurf, read `.agents/skills` as well, so a plain `install` reaches them. For any other tool, name its skills folder with `--dir`.

[claude-skills]: https://code.claude.com/docs/en/skills
[claude-memory]: https://code.claude.com/docs/en/memory
[cursor-skills]: https://cursor.com/docs/skills
[copilot-skills]: https://docs.github.com/en/copilot/concepts/agents/about-agent-skills
[copilot-mcp]: https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
[gemini-skills]: https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md
[codex-skills]: https://developers.openai.com/codex/skills
[codex-mcp]: https://developers.openai.com/codex/mcp

## MCP entry

The entry runs `codemap mcp` through the package manager of the project (`src/codemap-invocation.ts`):

| Project                                                                                                            | Command                                                                   |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Codemap is in `node_modules` from the project folder upwards, or a Yarn PnP project declares it                    | `npx codemap`, `pnpm exec codemap`, `yarn exec codemap` or `bunx codemap` |
| `package.json` declares a full version, pre-releases included, optionally with a leading `^` or `~`                | that version, through `npx`, `pnpm dlx`, `yarn dlx` or `bunx`             |
| `package.json` declares it in another way (`workspace:`, `file:`, git, a URL, a wider range, a tag), or not at all | `@stainless-code/codemap@latest`                                          |
| No `package.json`                                                                                                  | `codemap`, from PATH                                                      |

A project pin (`.codemap/version`) isn't written into the entry. The `codemap` that the entry starts follows it.

## `.gitignore` of the state folder

Codemap maintains its own self-managed **`<state-dir>/.gitignore`** (default `.codemap/.gitignore`) — a blacklist of generated artifacts (`index.db` + WAL/SHM, `audit-cache/` entry in the canonical list) reconciled to canonical on every codemap boot via `ensureStateGitignore` (`src/application/state-dir.ts`). **The cache of `--base`** physically lives at `<projectRoot>/.codemap/audit-cache/` (hardcoded; does not follow `--state-dir`). Project-tracked sources (`recipes/`, `config.{ts,js,json}`) default to tracked.

The user's root **`.gitignore`** is never touched by `codemap agents`. Future codemap versions can add new generated artifacts to the canonical blacklist; every consumer's project repairs itself on the next `codemap` invocation. **The setup logic IS the migration** — `ensureStateGitignore` reconciles on every boot (`src/application/state-dir.ts`).

## Live fetch surface (CLI + MCP + HTTP)

The skill is served in layers: a topic index by default, one topic on request, and the full document on request. The rule is served as one document:

| Surface                | Skill                                                                                | Rule                                                    |
| ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| CLI                    | `codemap skill` (topic index) · `codemap skill <topic>` · `codemap skill --full`     | `codemap rule`                                          |
| MCP                    | `codemap://skill` (topic index) · `codemap://skill/<topic>` · `codemap://skill/full` | `codemap://rule`                                        |
| HTTP (`codemap serve`) | `GET /resources/{encoded uri}` against the same URIs                                 | `GET /resources/{encoded uri}` against `codemap://rule` |

All three transports resolve to the same `assembleSkillIndex`, `assembleSkillTopic`, `assembleAgentContent("skill")` (full), and `assembleAgentContent("rule")` functions in `src/application/agent-content.ts` — there is no MCP-only or HTTP-only path for skill/rule content. `codemap://skill` matches the `codemap skill` default (index); every topic is its own listed resource (`codemap://skill/<topic>`) derived from `listSkillTopics()`; `codemap://skill/full` is the complete document. The MCP and HTTP paths share a lazy per-process cache via `readResource()` in `src/application/resource-handlers.ts` for schema/skill/rule/mcp-instructions; recipes, files, and symbols read live every call. The CLI re-assembles every call (cheap — markdown read + concat).

## MCP server instructions

`codemap mcp` sends a start text in the **`instructions`** field of the MCP **`initialize`** response. Clients put it into the agent's context in every session, so it holds only what each session needs: what Codemap is good for, which question goes to which tool, the rules against wrong answers, and how to read more. Everything else belongs in the description of the tool it is about, in a message next to the answer, or in a skill topic.

Clients cut long texts. What they document:

| Client                   | Start text                                                                 | Tool description                                                  | Resource                                                                          |
| ------------------------ | -------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Claude Code              | 4,096 characters, before 2.1.296 2,048 ([docs][cc-mcp])                    | the same, 16,384 when loaded through tool search ([docs][cc-mcp]) | not documented                                                                    |
| Cursor                   | not documented ([docs][cursor-mcp])                                        | not documented                                                    | not documented                                                                    |
| VS Code (GitHub Copilot) | not documented ([docs][vscode-mcp])                                        | not documented                                                    | the agent may not read them; return content in a tool result ([docs][vscode-mcp]) |
| Gemini CLI               | "appended to the system instructions", no limit named ([docs][gemini-mcp]) | not documented                                                    | not documented                                                                    |

[cc-mcp]: https://code.claude.com/docs/en/mcp#for-mcp-server-authors
[cursor-mcp]: https://cursor.com/docs/mcp
[vscode-mcp]: https://code.visualstudio.com/api/extension-guides/ai/mcp
[gemini-mcp]: https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md

So the start text has at most 2,000 characters, and a tool description at most 2,048. `mcp-server.test.ts` holds both, and checks that the tools, recipes and resources that the start text names exist.

| Surface             | URI / field                                   |
| ------------------- | --------------------------------------------- |
| MCP initialize      | `instructions` on handshake                   |
| MCP / HTTP resource | `codemap://mcp-instructions`                  |
| Source file         | `templates/agent-content/mcp-instructions.md` |

## MCP session lifecycle

Long-running **`codemap mcp`** stays up for the whole IDE session while the stdio pipe is open — **there is no idle timeout** that exits after N minutes without tool calls. Cursor / Claude Code spawn MCP once; they do not reliably respawn it mid-conversation, so an idle shutdown would break long pauses with no recovery path.

**Exit triggers (MCP):** client disconnect only — stdin EOF, stdout broken pipe (`EPIPE`), boot parent process gone, or SIGINT/SIGTERM. Implementation: `src/application/session-lifecycle.ts` (`createStdioDisconnectMonitor`).

**First index run:** both servers answer at once — `initialize`, the tool list, resources that need no index, `/health`, `/tools` and `/resources` — while the index is built or refreshed in the background. A call that needs the index waits up to 20 seconds. After that it returns an error that says the index is being built and how many files are done; over HTTP that is status 503 with `Retry-After`. The same call works once the index is ready.

**No idle timeout:** HTTP **`serve`** starts the watcher on the first authenticated request other than **`GET /health`** and keeps it until the server stops, as MCP does.

See [architecture.md § Session lifecycle wiring](./architecture.md#session-lifecycle-wiring).

## MCP tool allowlist

**`context.index_freshness`** — session bootstrap includes index-level freshness metadata: `commit_drift` (HEAD ≠ `last_indexed_commit`), `pending_sync` (watcher debounce queue or in-flight reindex), optional disk-drift counts when watch is off, and a single `warning` string when agents should pause or re-index. **`context.start_here`** (non-compact) adds inline index summary, intent-ranked `query_recipe` cards, and top hub files with export signatures (adaptive caps by file count; optional MCP/HTTP `include_snippets` for one-line previews). **`context.map_id`** + **`context.codebase_map`** (non-compact, default on) add a hash-stable routing card: top hub paths plus codemap CLI outcome aliases and session-start MCP tools — omit with `--no-codebase-map` / `include_codebase_map: false` or `--compact`. Debug intent biases `sample_markers` toward FIXME/TODO. **MCP:** array-shaped JSON tools (`query`, …) keep row payloads verbatim and append a second `content` block prefixed `@codemap/index_freshness`; object-shaped tools merge `index_freshness` inline. **HTTP:** `POST /tool/*` adds `X-Codemap-Pending-Sync`, `X-Codemap-Commit-Drift`, and `X-Codemap-Warning` headers without changing JSON bodies; **`GET /health`** includes full cheap `index_freshness` when the DB is readable. Complements the per-file `stale` of `show --source`. See [architecture.md § Context wiring](./architecture.md#context-wiring).

**MCP ToolAnnotations** — `tools/list` (and HTTP `GET /tools`) expose advisory `readOnlyHint` / `destructiveHint` / `idempotentHint` per tool so clients can gate auto-approval. Read paths (`query`, `show`, `changes`, …) → `readOnlyHint: true`; disk-write apply tools → `destructiveHint: true` (writes still require `yes: true`); index mutators (`save_baseline`, `drop_baseline`, `ingest_coverage`) → `readOnlyHint: false` without `destructiveHint`.

**`CODEMAP_MCP_TOOLS`** — comma-separated snake_case MCP tool names. When set, only listed tools register (stderr lists the active set). Unknown names are ignored with a warning. Unset = all tools (default). **`query_batch`** registers only when listed or when unset (eval ablation).

Example: `CODEMAP_MCP_TOOLS=query,context,show codemap mcp --no-watch`

**Agent eval live arms** — see [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) for `AGENT_EVAL_MODE=live`, log comparison, and the minimal eval subset (`query`, `query_recipe`).

## Section assembler and `*.gen.md`

`templates/agent-content/<kind>/` is a directory of section files concatenated in lexical name order (joined with a blank line). A numeric prefix (`00-`, `10-`, …) controls section order so renumbering is a file-rename, never a code edit.

`*.gen.md` files have special semantics: if a renderer is registered for the path `<kind>/<filename>` in the `RENDERERS` map (in `agent-content.ts`), the renderer's output replaces the on-disk file body at assembly time. The on-disk file still controls section ordering and carries a hand-written fallback for environments where the renderer's data source is unreachable (today: none).

Current skill section layout (each file is one topic; `topic` and `when` are stripped from full-document output):

| File                    | Topic id          | Source                                    | Updates when                                                            |
| ----------------------- | ----------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `00-overview.md`        | `overview`        | Hand-written                              | Rare (intro / CLI usage / output contract)                              |
| `10-recipes.md`         | `recipes`         | Hand-written                              | Rare (recipe aliases / suppressions / output flags)                     |
| `12-baselines.md`       | `baselines`       | Hand-written                              | Rare (compare with a commit or a saved baseline)                        |
| `13-gates.md`           | `gates`           | Hand-written, set compared by a test      | Every change of `STARTER_GATES`                                         |
| `14-servers.md`         | `servers`         | Hand-written                              | Rare (MCP / HTTP / watch commands)                                      |
| `16-tools.md`           | `tools`           | Hand-written                              | Rare (MCP/HTTP tool catalog)                                            |
| `18-apply.md`           | `apply`           | Hand-written                              | Rare (apply workflow / renames / affected tests)                        |
| `19-resources.md`       | `resources`       | Hand-written                              | Rare (resource URIs / launching / determinism / examples)               |
| `20-recipes.gen.md`     | `recipe-catalog`  | Generated from `listQueryRecipeCatalog()` | Every recipe added under `templates/recipes/` or `<state-dir>/recipes/` |
| `30-schema.gen.md`      | `schema`          | Generated from `createTables()` DDL       | Every column / table added in `src/db.ts`                               |
| `40-query-patterns.md`  | `query-patterns`  | Hand-written                              | Rare (basic / dep / component / CSS / agg examples)                     |
| `50-maintenance.md`     | `maintenance`     | Hand-written                              | Rare (re-indexing guidance)                                             |
| `60-citations.md`       | `citations`       | Hand-written                              | Rare (citation workflow / `verify` / decision surfaces)                 |
| `90-troubleshooting.md` | `troubleshooting` | Hand-written                              | Rare (FAQ)                                                              |

Every skill section file declares YAML frontmatter `topic:` (lowercase id; `full` reserved) and `when:` (one-line index text saying when to reach for it). `codemap skill` / `codemap://skill` renders the index from those declarations; `codemap skill <topic>` / `codemap://skill/<topic>` renders one file's body; `--full` / `codemap://skill/full` concatenates all bodies in lexical order. Adding a topic needs one new section file declaring both fields — no code change. Adding a new generated section: write a renderer, register it in `RENDERERS`, drop a placeholder `XX-name.gen.md` declaring `topic` and `when` in the kind directory (the placeholder body is the offline-fallback prose). No assembler change.

## Implementation (for contributors)

| Source                                     | Role                                                                                                                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`src/cli/cmd-agents.ts`**                | Flags, help and output lines. Lazy-loaded from **`src/cli/main.ts`**.                                                                                                                                  |
| **`src/application/agents-tools.ts`**      | The table of tools. A new tool is a new row.                                                                                                                                                           |
| **`src/application/agents-setup.ts`**      | `installAgents`, `agentsStatus`, `uninstallAgents` and the MCP command.                                                                                                                                |
| **`src/application/agents-receipt.ts`**    | The receipt.                                                                                                                                                                                           |
| **`src/application/agents-files.ts`**      | Writes several files or none of them, and removes empty folders.                                                                                                                                       |
| **`src/application/agents-parts.ts`**      | What Codemap puts into one file: all of it, one MCP entry or one marked section.                                                                                                                       |
| **`src/application/agents-old-setup.ts`**  | Finds what `agents init` of 0.12 to 0.15 wrote, by the hashes of its texts.                                                                                                                            |
| **`src/jsonc.ts`**                         | Reads JSON with comments, and edits one member without changing any other byte.                                                                                                                        |
| **`src/codemap-invocation.ts`**            | Which command starts codemap in a project (`resolveCodemapCliInvocation`); shared with `scripts/codemap-invocation.mjs`.                                                                               |
| **`src/templates-path.ts`**                | **`resolveTemplatesDir()`**, where the bundled `templates/` are.                                                                                                                                       |
| **`src/cli/cmd-skill.ts`**                 | `codemap skill` / `codemap rule` verbs: `skill` prints the topic index by default, one topic for `<topic>`, or the full document for `--full`; `rule` prints the full rule.                            |
| **`src/application/agent-content.ts`**     | `assembleAgentContent`, `assembleSkillIndex`, `assembleSkillTopic`, `listSkillTopics` (section frontmatter declares `topic` + `when`), `RENDERERS` map, `renderRecipesSection`, `renderSchemaSection`. |
| **`src/application/resource-handlers.ts`** | `readSkill` (index) / `readSkillFull` / `readSkillTopic` / `readRule` (MCP + HTTP resource handlers; delegate to `agent-content.ts`).                                                                  |

Do **not** duplicate the table of tools, the receipt or the section assembler in **README.md** or **packaging.md** — link **here** instead.

## Shipped agent & indexing milestones

Maintainer inventory — contracts live in [architecture.md](./architecture.md), [golden-queries.md](./golden-queries.md), and [glossary.md](./glossary.md); not duplicated on [roadmap.md](./roadmap.md).

**Wave 1–2** ([#126](https://github.com/stainless-code/codemap/pull/126)–[#138](https://github.com/stainless-code/codemap/pull/138)): MCP instructions, allowlist, WSL watch, trace/explore/node, MCP entries for agents, affected tests, index lock/`unlock`, parse-worker hardening, field-qualified search.

**Agent eval** ([#139](https://github.com/stainless-code/codemap/pull/139) probe + [#144](https://github.com/stainless-code/codemap/pull/144) live MCP arms + log comparison): see [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness).

**Warm-path / bootstrap** — `index_freshness` on `context` / tool metadata / HTTP headers ([#149](https://github.com/stainless-code/codemap/pull/149)); `start_here` composer ([#151](https://github.com/stainless-code/codemap/pull/151)); adaptive output budgets ([#152](https://github.com/stainless-code/codemap/pull/152)); MCP session lifecycle ([#153](https://github.com/stainless-code/codemap/pull/153); **no MCP idle timeout** — [architecture § Session lifecycle](./architecture.md#session-lifecycle-wiring)); PM-aware MCP spawn ([#154](https://github.com/stainless-code/codemap/pull/154)); VS Code workspace root in MCP ([#156](https://github.com/stainless-code/codemap/pull/156)).

## Related

- [architecture.md](./architecture.md) — CLI chunks, layering.
- [.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md) — **`.agents/`** + **`.cursor/`** wiring, **`main`** / PR workflow.
- [why-codemap.md](./why-codemap.md) — why SQL + index for agents.
