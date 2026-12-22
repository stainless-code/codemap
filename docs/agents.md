# Agent templates and `codemap agents init`

**Doc index:** [README.md](./README.md). **Package layout:** [packaging.md](./packaging.md) (`templates/` on npm). **CLI layering:** [architecture.md § Key Files](./architecture.md#key-files).

## What it does

The published package ships two parallel directories under `templates/`:

| Directory                      | Role                                                                                                                                             | Lifecycle                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **`templates/agents/`**        | Consumer-disk targets — what **`codemap agents init`** copies into **`<project>/.agents/`**                                                      | Stable across releases; only changes when the pointer protocol shape changes |
| **`templates/agent-content/`** | Server-side source served by **`codemap skill`** (index, topic, `--full`) / **`codemap rule`** / **`codemap://skill...`** / **`codemap://rule`** | Updates every release as recipes / schema / narrative evolve                 |

The split exists so consumers can `bun update @stainless-code/codemap` and pick up today's reference content automatically — **the file on their disk is a thin pointer that always fetches live**. No `agents init --force` needed unless the pointer shape itself changes.

This repo also has [`.agents/`](../.agents/) for Codemap development (CLI from source); after the v1 pointer rewrite it mirrors `templates/agents/` (pointers, not fat content). Drift between the two should be zero — both regenerate from the same templates via `bun src/index.ts agents init --force`.

**Maintenance discipline (post-pointer-protocol):**

- **Code, schema, recipe changes** → auto-flow into the served skill via `*.gen.md` renderers in `src/application/agent-content.ts`. No template edit required.
- **Hand-written narrative changes** → edit the relevant topic section under `templates/agent-content/skill/*.md` directly. Each section file's frontmatter declares its `topic` id and one-line `when` index text; adding a topic needs only a new section file declaring both. Single source of truth.
- **Pointer template shape changes** (frontmatter schema, fetch instructions, marker comments) → edit `templates/agents/{rules/codemap,skills/codemap/SKILL}.md` AND bump `EXPECTED_POINTER_VERSION` in `src/application/agent-content.ts` so consumers see the staleness nag and re-run `agents init --force`.

**Query examples** in the bundled **codemap** rule and skill lead with **`codemap query --json`** (agents and automation). Omit **`--json`** when you want **`console.table`** in a terminal — see [README.md § CLI](../README.md#cli).

```bash
codemap agents init
codemap agents init --force
codemap agents init --interactive   # or -i; requires a TTY
codemap agents init --mcp             # print MCP config (writes no MCP files; still sets up .agents/)
codemap agents init --mcp --write     # write MCP config (default project-local targets; Windsurf only when you name it, or with --all)
codemap agents init --agent cursor --mcp --write   # exact scope: Cursor rules + Cursor MCP only
codemap agents init --detect --mcp --write          # only hosts that already have a setup in this project
codemap agents init --targets cursor,copilot       # non-interactive: subset of integrations (no MCP)
codemap agents init --targets copilot                    # Copilot instructions only (no MCP)
codemap agents init --targets windsurf --link-mode copy  # rule mirrors as copies (sandboxes / Windows)
codemap agents init --git-hooks       # opt-in background index on git events
codemap agents init --no-git-hooks    # remove codemap hook blocks
codemap agents init --uninstall       # remove only what codemap wrote; your files stay
```

- **`--force`** — if **`.agents/`** already exists, delete only the **same file paths** that ship in **`templates/agents`** (under **`rules/`** and **`skills/`**), then copy those files from the template. Any **other** files next to them (your custom rules, extra skill dirs, notes at **`.agents/`** root, etc.) are **not** removed. IDE mirrors (`.cursor/rules`, `.windsurf/rules`, …) sync **only bundled rule paths** (today `rules/codemap.md`) — not your whole **`.agents/`** tree and not skills. Cursor loads skills from **`.agents/skills/`** natively. **`--force`** overwrites an existing IDE mirror **only** when it has **`<!-- codemap-init:managed -->`** or matches the **legacy mirror heuristic** (see [§ IDE mirror provenance](#ide-mirror-provenance-codemap-initmanaged)). Pointer files (`CLAUDE.md`, …): **`--force`** refreshes the `codemap-pointer` section only; your prose outside the markers is kept. Use **`--interactive`**, not a bare **`interactive`** argument (unknown tokens are rejected).
- **`--interactive`** — multiselect which tools to wire (see below); choose **symlink** vs **copy** for integrations that mirror **bundled** **`.agents/rules`** paths. Uses [**@clack/prompts**](https://github.com/bombshell-dev/clack); **non-TTY** runs exit with an error. Mutually exclusive with **`--targets`**, **`--agent`**, **`--all`** and **`--mcp` / `--write`** (the prompt asks about MCP config).
- **`--targets`** — comma-separated integration ids (`cursor`, `copilot`, `claude-md`, `windsurf`, `continue`, `cline`, `amazon-q`, `agents-md`, `gemini-md`) or repeated `--targets` flags. Wires IDE mirrors without a TTY. With **`--mcp --write`**, only MCP configs for the selected integrations are written (e.g. `cursor` alone → `.cursor/mcp.json` only, not root `.mcp.json`). Default **`--link-mode`** is **symlink** when omitted. Unknown ids exit 1 with the valid list.
- **`--agent`** — exact scope, like `--targets` but also accepts the MCP-host aliases `vscode` (→ `copilot`), `claude-code` (→ `claude-md`) and `gemini` (→ `gemini-md`). Repeatable and comma-separated; unknown ids (including `constructor`) exit 1 listing the valid ids. Mutually exclusive with **`--all`** and **`--interactive`**.
- **`--dir <path>`** — initialize exactly this directory (relative to the current directory) instead of the project root.
- **`--all`** — every integration and, with **`--mcp`**, every MCP target (including the user-global Windsurf MCP config). **`--targets windsurf`** selects that user-global config too. Without **`--all`**, **`--agent windsurf`** or **`--targets windsurf`**, a non-interactive run writes nothing outside the project. Mutually exclusive with **`--agent`**, **`--targets`**, **`--detect`** and **`--interactive`**.
- **`--detect`** — wire only hosts that already have a setup in the project: a config folder with something in it (`.cursor/`, `.vscode/`, `.continue/`, `.cline/` or `.clinerules/`, `.amazonq/`, `.windsurf/`, `.claude/`, `.gemini/`), a non-empty `.mcp.json` (Claude Code), or a non-empty instruction file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.github/copilot-instructions.md`). A single `.clinerules` file is named and skipped, because codemap adds its rule to a `.clinerules/` folder. An empty folder does not count, and neither do files codemap itself wrote (its rule mirrors and pointer-only instruction files). The run names each host it found and the path that proves it; with **`--mcp`** it prints (or with **`--write`**, writes) MCP config only for those hosts. It never looks at the home directory, so the user-global Windsurf MCP config is never detected. When it finds no host, it says so and does what a bare run does. Mutually exclusive with **`--agent`**, **`--targets`**, **`--all`** and **`--interactive`**; combines with **`--mcp`**, **`--write`**, **`--dir`** and **`--force`**.
- **`--mcp`** — print the PM-aware MCP config (all project-local defaults, or the subset for `--agent` / `--targets` / `--detect`); writes no MCP files, still sets up **`.agents/`**. **`--mcp --write`** writes it, and **`--write`** alone means both. A bare run with neither flag writes only **`.agents/`** plus codemap's own **`.codemap/`** state.
- **`--link-mode`** — `symlink` or `copy`; only valid when a rule-mirror integration is selected via **`--targets`** / **`--agent`** (or **`--all`** / **`--detect`**).
- **`--uninstall`** — remove what **`codemap agents init`** wrote, and print one line per thing removed or kept (with the reason kept). Bundled **`.agents/`** files go only when unchanged or carrying **`<!-- codemap-init:managed -->`** on its own line — a file with that marker is removed even if somebody edited it; tool rule files go only when they are links to those bundled files or copies with the marker. The codemap section (between **`codemap-pointer`** markers) is cut out of **`CLAUDE.md`**, **`AGENTS.md`**, **`GEMINI.md`** and **`.github/copilot-instructions.md`** — your text before and after stays byte-identical, line endings included (a file that ended without a final line break gains one on the round trip, because install writes the same blank line either way); a file left empty is deleted — including a file holding only codemap's section behind a byte order mark, and an old unmarked pointer file in the legacy shape codemap wrote before markers (the same shape install upgrades whole). The **`codemap`** MCP entry is removed only when its command is a spawn form codemap writes (for example `npx codemap`, `pnpm exec codemap`, `bunx codemap`, or a dlx of **`@stainless-code/codemap@<version>`** running `mcp`, declared ranges such as `@stainless-code/codemap@^1.2.3` included); another command under the same name stays, as do foreign servers and other keys. Config files are edited in place with the JSONC editor install uses: comments, byte order marks, indentation and line endings elsewhere stay, and a comment on codemap's own entry line goes with it. A file that cannot be parsed is left untouched and named, exit 1, while the other steps still run. Links are never followed when deleting — a linked folder or file is left alone and named, except codemap's own rule links. Git hook blocks are removed with the same code as **`--no-git-hooks`** (a linked hook file is named and kept; the other hooks are still cleaned), the **`mcp__codemap__*`** permission comes out of **`.claude/settings.json`**, and folders left empty by the removal are removed. The user-global Windsurf MCP config is touched only with **`--all`** or an explicit **`windsurf`**; with **`--agent`** / **`--targets`** only that agent's pieces go (the shared **`.agents/`** files and the git hooks stay). Without a scope flag everything in the project goes. **`.codemap/`** (the index) always stays; the output says to delete the folder yourself if you want it gone. No state file records what was removed, so a second run removes nothing. If one step fails, the others still run and the exit code is 1. Refused with **`--force`**, **`--mcp`**, **`--write`**, **`--interactive`**, **`--git-hooks`** / **`--no-git-hooks`**, **`--link-mode`** and **`--detect`**. A JSON config with nothing else in it is deleted, because codemap cannot know whether the empty file was there before install. Two limits: a trailing comma after the member before codemap's entry is dropped with the separator comma when the entry is removed, and a server map left empty by the removal is dropped too, because codemap cannot tell it from a map it created.

- **`--mcp-invocation global|auto`** — `codemap agents init --mcp --write --mcp-invocation global` writes MCP configs that call a global `codemap` on PATH (`command: "codemap"` on every platform) instead of package-manager resolution; `auto` (default) keeps the detection below. The flag alone only prints (it implies **`--mcp`**); **`--write`** writes. **`--interactive`** also accepts it for the MCP step and writes only after the prompt is confirmed. With `global` and no `codemap` on PATH, init warns that these configs need one and names the exact installs (`npm install -g @stainless-code/codemap` or `brew install stainless-code/tap/codemap`).

## Git and `.gitignore`

Codemap maintains its own self-managed **`<state-dir>/.gitignore`** (default `.codemap/.gitignore`) — a blacklist of generated artifacts (`index.db` + WAL/SHM, `audit-cache/` entry in the canonical list) reconciled to canonical on every codemap boot via `ensureStateGitignore` (`src/application/state-dir.ts`). **`audit --base` cache** physically lives at `<projectRoot>/.codemap/audit-cache/` (hardcoded; does not follow `--state-dir`). Project-tracked sources (`recipes/`, `config.{ts,js,json}`) default to tracked.

The user's root **`.gitignore`** is no longer touched by `codemap agents init`. Future codemap versions can add new generated artifacts to the canonical blacklist; every consumer's project repairs itself on the next `codemap` invocation. **The setup logic IS the migration** — `ensureStateGitignore` reconciles on every boot (`src/application/state-dir.ts`).

## Optional IDE / tool wiring

All integrations reuse the **same** bundled content under **`.agents/`**. Symlink-style rows use one **link mode** for the whole run (**symlink** or **copy**) when any of them is selected.

| Integration                           | What gets created                                                                             | Notes                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cursor**                            | **`.cursor/rules`** → bundled **`.agents/rules`** paths; skills stay in **`.agents/skills/`** | Per-file symlink or copy of **bundled** rule paths only (not your whole **`.agents/`** tree). Cursor loads skills from `.agents/skills/` natively. |
| **Windsurf**                          | **`.windsurf/rules`** → bundled **`.agents/rules`** paths                                     | Bundled rules only.                                                                                                                                |
| **Continue**                          | **`.continue/rules`** → bundled **`.agents/rules`** paths                                     | [Continue rules](https://docs.continue.dev/customize/rules).                                                                                       |
| **Cline**                             | **`.clinerules`** → bundled **`.agents/rules`** paths                                         | Per-file symlink or copy (bundled paths only).                                                                                                     |
| **Amazon Q**                          | **`.amazonq/rules`** → bundled **`.agents/rules`** paths                                      | [AWS rules](https://aws.amazon.com/blogs/devops/mastering-amazon-q-developer-with-rules/).                                                         |
| **GitHub Copilot**                    | **`.github/copilot-instructions.md`**                                                         | Pointer + link to [GitHub Docs](https://docs.github.com/copilot/customizing-copilot/adding-custom-instructions-for-github-copilot).                |
| **Claude Code**                       | **`CLAUDE.md`**                                                                               | Root onboarding pointer.                                                                                                                           |
| **Zed / JetBrains / Aider (generic)** | **`AGENTS.md`**                                                                               | Many tools read root **`AGENTS.md`**; JetBrains/Aider have no single mandated path — this file is the shared hook.                                 |
| **Gemini**                            | **`GEMINI.md`**                                                                               | For integrations that load **`GEMINI.md`**.                                                                                                        |

## Git hooks (opt-in freshness)

When the file watcher is off (WSL `/mnt/*` mounts, `CODEMAP_WATCH=0`, etc.), **`codemap agents init --git-hooks`** asks Git for the hooks folder (`git rev-parse --git-path hooks`) and installs marker-delimited blocks in **`post-commit`**, **`post-merge`**, and **`post-checkout`** that run `( PATH="$PWD/node_modules/.bin:$PATH" codemap >/dev/null 2>&1 & )` — non-blocking background incremental index, with the project's own `node_modules/.bin` first so a dev-dependency codemap is found too (`$PWD` is the worktree top, where Git runs hooks). Below the top of the worktree the command is refused. In a linked worktree the hooks go to the repository's shared hooks folder and run for all worktrees; **`--no-git-hooks`** changes that shared folder too (though it is outside the project), names it, and applies to all worktrees. When **`core.hooksPath`** is set (Husky, lefthook, global config), codemap writes no hook: it prints the hooks folder and the exact block to add, notes that non-Husky hook files must be executable, names `.husky/post-commit` and so on under `.husky/_`, and exits 1. **`--no-git-hooks`** removes only codemap-marked blocks from `.git/hooks` and Git's hooks folder when it lies inside the project, leaves a `core.hooksPath` folder outside the project alone, and names any Husky `.husky/post-commit` files still to clean by hand. The hooks run a `codemap` found on `PATH` only (never a project's own `node_modules/.bin`, which a checked-out branch could bring along); when none is found, init says in one line that the hooks do nothing until codemap is installed globally (Homebrew or npm) and that every `codemap query` refreshes the index anyway. Existing hooks keep their content and mode; a non-executable hook is made executable, and if chmod fails codemap warns that Git will ignore it. Removing restores user lines byte for byte, except a file without a final line break gains one; blank or shebang-only hooks stay, and an empty hook file is deleted. Hooks codemap creates start with `#!/bin/sh`, so Git on Windows runs them. Hooks with broken codemap markers are left unchanged and the command exits 1. Interactive init offers hooks automatically when [`watch-policy.ts`](../src/application/watch-policy.ts) would disable the watcher for the project root and hooks can be installed there.

Concurrent indexers (CLI, MCP `--watch`, git hooks) coordinate via **`<state-dir>/index.lock`**. If indexing fails with “Index already running” after a crash, run **`codemap unlock`**. Per-file parse failures append to **`<state-dir>/errors.log`**.

## Pointer files

Root / Copilot **pointer** files (**`CLAUDE.md`**, **`AGENTS.md`**, **`GEMINI.md`**, **`.github/copilot-instructions.md`**) use a **managed section** between **`<!-- codemap-pointer:begin -->`** and **`<!-- codemap-pointer:end -->`** (HTML comments — usually hidden in rendered Markdown):

| Situation                                                                    | Behavior                                                                                                       |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| File missing                                                                 | Write that section (with markers).                                                                             |
| File exists, section present                                                 | **Replace only** that section in place, refresh each one where it stands; template updates fix **stale** text. |
| File exists, no section, but content looks like an **old** Codemap-only file | **Replace whole file** with the managed section (one-time migration).                                          |
| File exists with other content (e.g. your team intro)                        | **Append** the managed section **once**.                                                                       |
| **`--force`**                                                                | Refresh the **managed pointer section** only; user content outside markers is preserved.                       |

Append alone would duplicate on every run — markers + replace are what prevent duplicates and staleness.

## IDE mirror provenance (`codemap-init:managed`)

Bundled templates ship **`<!-- codemap-init:managed -->`**. **Copy mode** writes that marker into IDE mirror files; **symlink mode** inherits it from the **`.agents/`** target (init checks marker content through the link).

| Surface                                                                         | `--force` overwrite policy                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`.agents/`** bundled paths (`rules/codemap.md`, `skills/codemap/SKILL.md`, …) | Always refreshed — path whitelist only; marker not required.                                                                                                                                                                                                                                           |
| **IDE mirrors** (`.cursor/`, `.windsurf/`, …)                                   | Only when the dest file has **`codemap-init:managed`**, or content matches a **legacy Codemap mirror** (pre-marker copy from bundled templates: `codemap query` plus `codemap-pointer-version`, `codemap://rule`, or `stainless-code/codemap`). User-owned files at those paths are never overwritten. |

**Legacy heuristic caveat:** Long user-authored prose at a bundled mirror path that quotes official Codemap docs could match once — delete that file manually if **`--force`** refreshes something you did not intend.

**Upgrading from pre-marker init:** Re-run **`codemap agents init --force`** with your IDE targets selected (or **`--interactive`**). Copy-mode mirrors from older inits are migrated once via the legacy heuristic; symlink mode needs no mirror migration (init reads markers through the link into **`.agents/`**). If **`--force`** still refuses a mirror path, delete that single file manually and re-run init.

Cursor no longer writes **`.cursor/skills/`**. Leftover Codemap-managed skill mirrors from an older init still register as duplicates until you delete those files (keep any skill dirs you authored yourself). Init does not garbage-collect that directory.

## Live fetch surface (CLI + MCP + HTTP)

Once `agents init` has written the pointer templates, the consumer's disk holds ~18-line SKILL + ~25-line rule. The skill is served in layers: a topic index by default, one topic on request, and the full document on request. The rule is served as one document:

| Surface                | Skill                                                                                | Rule                                                    |
| ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| CLI                    | `codemap skill` (topic index) · `codemap skill <topic>` · `codemap skill --full`     | `codemap rule`                                          |
| MCP                    | `codemap://skill` (topic index) · `codemap://skill/<topic>` · `codemap://skill/full` | `codemap://rule`                                        |
| HTTP (`codemap serve`) | `GET /resources/{encoded uri}` against the same URIs                                 | `GET /resources/{encoded uri}` against `codemap://rule` |

All three transports resolve to the same `assembleSkillIndex`, `assembleSkillTopic`, `assembleAgentContent("skill")` (full), and `assembleAgentContent("rule")` functions in `src/application/agent-content.ts` — there is no MCP-only or HTTP-only path for skill/rule content. `codemap://skill` matches the `codemap skill` default (index); every topic is its own listed resource (`codemap://skill/<topic>`) derived from `listSkillTopics()`; `codemap://skill/full` is the complete document. The MCP and HTTP paths share a lazy per-process cache via `readResource()` in `src/application/resource-handlers.ts` for schema/skill/rule/mcp-instructions; recipes, files, and symbols read live every call. The CLI re-assembles every call (cheap — markdown read + concat).

Old consumer pointer files that only say `codemap skill` now receive the index; its first lines tell the agent how to fetch `<topic>` and `--full`.

## MCP server instructions

`codemap mcp` passes a tool-selection playbook in the MCP **`initialize`** response **`instructions`** field. MCP clients (Cursor, Claude Code, etc.) inject this into the agent system prompt — operational guidance only (which tool when, common chains, anti-patterns). The playbook points at the skill topic index **`codemap://skill`** (topics at **`codemap://skill/<topic>`**, full document **`codemap://skill/full`**) and the rule at **`codemap://rule`**.

| Surface             | URI / field                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| MCP initialize      | `instructions` on handshake                                                                                    |
| MCP / HTTP resource | `codemap://mcp-instructions`                                                                                   |
| Source file         | `templates/agent-content/mcp-instructions.md` (assembled by `assembleMcpInstructions()` in `agent-content.ts`) |

Recipe ids cited in the playbook are machine-validated in tests against the live catalog (`extractMcpInstructionRecipeIds`).

## MCP session lifecycle

Long-running **`codemap mcp`** stays up for the whole IDE session while the stdio pipe is open — **there is no idle timeout** that exits after N minutes without tool calls. Cursor / Claude Code spawn MCP once; they do not reliably respawn it mid-conversation, so an idle shutdown would break long pauses with no recovery path.

**Exit triggers (MCP):** client disconnect only — stdin EOF, stdout broken pipe (`EPIPE`), boot parent process gone, or SIGINT/SIGTERM. Implementation: `src/application/session-lifecycle.ts` (`createStdioDisconnectMonitor`).

**Not idle timeout:** HTTP **`serve --watch`** uses a 5s **watch release grace** after the last non-`/health` request — that stops chokidar between stateless requests, not the MCP/HTTP process. **`GET /health`** never acquires a watch client.

See [architecture.md § Session lifecycle wiring](./architecture.md#session-lifecycle-wiring).

## MCP tool allowlist

**`context.index_freshness`** — session bootstrap includes index-level freshness metadata: `commit_drift` (HEAD ≠ `last_indexed_commit`), `pending_sync` (watcher debounce queue or in-flight reindex), optional disk-drift counts when watch is off, and a single `warning` string when agents should pause or re-index. **`context.start_here`** (non-compact) adds inline index summary, intent-ranked `query_recipe` cards, and top hub files with export signatures (adaptive caps by file count; optional MCP/HTTP `include_snippets` for one-line previews). **`context.map_id`** + **`context.codebase_map`** (non-compact, default on) add a hash-stable routing card: top hub paths plus codemap CLI outcome aliases and session-start MCP tools — omit with `--no-codebase-map` / `include_codebase_map: false` or `--compact`. MCP initialize **`instructions`** also carry `map_id` and top three hubs; call **`context`** for the full map. Debug intent biases `sample_markers` toward FIXME/TODO. **MCP:** array-shaped JSON tools (`query`, …) keep row payloads verbatim and append a second `content` block prefixed `@codemap/index_freshness`; object-shaped tools merge `index_freshness` inline. **HTTP:** `POST /tool/*` adds `X-Codemap-Pending-Sync`, `X-Codemap-Commit-Drift`, and `X-Codemap-Warning` headers without changing JSON bodies; **`GET /health`** includes full cheap `index_freshness` when the DB is readable. Complements per-file `validate` / snippet `stale`. See [architecture.md § Context wiring](./architecture.md#context-wiring).

**MCP ToolAnnotations** — `tools/list` (and HTTP `GET /tools`) expose advisory `readOnlyHint` / `destructiveHint` / `idempotentHint` per tool so clients can gate auto-approval. Read paths (`query`, `show`, `audit`, …) → `readOnlyHint: true`; disk-write apply tools → `destructiveHint: true` (writes still require `yes: true`); index mutators (`save_baseline`, `drop_baseline`, `ingest_coverage`, `ingest_churn`) → `readOnlyHint: false` without `destructiveHint`.

**`CODEMAP_MCP_TOOLS`** — comma-separated snake_case MCP tool names. When set, only listed tools register (stderr lists the active set). Unknown names are ignored with a warning. Unset = all tools (default). **`query_batch`** registers only when listed or when unset (eval ablation).

Example: `CODEMAP_MCP_TOOLS=query,context,show codemap mcp --no-watch`

**Agent eval live arms** — see [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) for `AGENT_EVAL_MODE=live`, log comparison, and the minimal eval subset (`query`, `query_recipe`).

## MCP wiring via `agents init`

**`codemap agents init --mcp`** prints the MCP config and writes no MCP files; **`--mcp --write`** (or the interactive prompt) writes it, without duplicating skill/rule markdown. Registry source of truth: **`src/agents-init-mcp-registry.ts`** (`AGENTS_INIT_MCP_REGISTRY`).

| Target             | Files written                                                                                                                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cursor             | `.cursor/mcp.json` — PM-resolved spawn + `mcp --watch --root ${workspaceFolder}` (e.g. `npx codemap`, `pnpm exec codemap`, `yarn exec codemap`, `bunx codemap`)                                                                                      |
| Claude Code        | `.mcp.json` + `.claude/settings.json` — `permissions.allow` includes `mcp__codemap__*`                                                                                                                                                               |
| VS Code / Copilot  | `.vscode/mcp.json` — `servers.codemap` with `type: stdio` + `mcp --watch --root ${workspaceFolder}` (PM-resolved spawn, same tail as Cursor)                                                                                                         |
| Continue           | `.continue/mcpServers/codemap-mcp.json` (JSON `mcpServers`; also accepted from Cursor/Cline exports)                                                                                                                                                 |
| Amazon Q Developer | **`.amazonq/default.json`** (IDE canonical) + **`.amazonq/mcp.json`** (legacy workspace; still read when global `useLegacyMcpJson` is true — AWS default). [AWS MCP IDE docs](https://docs.aws.amazon.com/amazonq/latest/qdeveloper-ug/mcp-ide.html) |
| Gemini CLI         | `.gemini/settings.json` — top-level `mcpServers.codemap`                                                                                                                                                                                             |
| Cline              | `.cline/mcp.json` ([Cline CLI reference](https://docs.cline.bot/cli/cli-reference); global IDE settings may also use `~/.cline/data/settings/cline_mcp_settings.json`)                                                                               |
| Windsurf (Cascade) | `~/.codeium/windsurf/mcp_config.json` ([Windsurf docs](https://docs.windsurf.com/windsurf/cascade/mcp) — user-global only; written when Windsurf integration is selected)                                                                            |

With **`--mcp --write`** and no **`--agent`** / **`--targets`** filter, all **project-local** rows above are written except **Windsurf**, which has no documented workspace MCP path and is user-global only — it is written only with **`--all`**, **`--agent windsurf`** or **`--targets windsurf`**. With **`--detect`**, only the detected hosts' rows are printed or written, and never the user-global Windsurf row.

Merge is idempotent: foreign MCP servers and existing settings keys are preserved; only the `codemap` server entry and permission pattern are upserted. **`command` / spawn args are resolved from the project.** The local PM runner is used (e.g. `pnpm exec codemap`, `yarn exec codemap`, `bunx codemap`) when `@stainless-code/codemap` is installed: in `node_modules` from the project folder upwards, or a Yarn PnP project (`.pnp.cjs` / `.pnp.js`) declares it. Otherwise PM dlx runs the version from the nearest `package.json` that declares it (`dependencies`, `devDependencies` or `optionalDependencies`) — a full `x.y.z`, pre-releases included, optionally with a leading `^` or `~`. Anything else runs `@stainless-code/codemap@latest`: nothing declared, `workspace:`, `file:`, git, URLs, `1.x`, ranges with spaces or `<>*|`, and tags such as `next`. A package named just `codemap` is unrelated and ignored. Yarn classic may fall back to `npx` per `package-manager-detector`; Bun uses **`bunx`**, not `bun x`. Init logs the chosen invocation (`MCP CLI: …`). **`auto` never picks the global command on its own:** a committed config must start on a teammate's machine that may have no global install (and global installs drift in version), while the package-manager form works wherever Node tooling is present — choose `global` explicitly where you control the machines and want no per-launch package-manager wait or network fetch.

**Side-effect-only re-runs:** When `.agents/` already exists, `codemap agents init --mcp --write` (plain `--mcp` only prints), **`--interactive`** target wiring (or any explicit integration targets), or `--git-hooks` still apply without `--force`. `codemap agents init --no-git-hooks --mcp --write` uninstalls hook blocks and writes MCP even when `.agents/` is absent. Template refresh still requires `--force`. Edits to existing JSON files are byte-preserving: only the `codemap` entry (and the Claude permission pattern) changes, so indentation, line endings, comments, trailing commas, a byte-order mark and long numbers elsewhere in the file survive. A file that really cannot be parsed, or whose `mcpServers` / `servers` **shape** is invalid, is named, the entry to add by hand is printed, the other tools are still written, and the run exits 1 — init never wipes or resets those maps, even with **`--force`**. The one exception: with **`--force`**, an invalid `permissions.allow` in `.claude/settings.json` (not an array, or holding non-strings) is replaced by its valid entries plus codemap's permission — a non-array becomes just codemap's permission. A `codemap` entry that codemap did not write (another command, its own `env`, extra flags, your own `disabled` setting) is kept as it is without **`--force`**; the output shows what codemap would write, and the summary lists the file under `kept:`. **`--force`** replaces your entry too. While your entry stands in `.mcp.json` (kept, or the file could not be written), the `mcp__codemap__*` permission in `.claude/settings.json` is skipped and the output says so, so it never pre-approves tools of a server codemap did not write. Keeping your entry is not a failure — the run still exits 0; only real failures (unreadable file, link outside the project, no write access) exit 1. A config or instruction file whose real path lands outside the project (or outside the home folder for user-global configs) — through the file's own link, a linked folder on its path, or a chain of links — is not written through; links that stay inside keep working. A refused instruction file (for example `CLAUDE.md` linking outside) is named as failed, the remaining targets still run, and the run exits 1. Foreign MCP servers in a valid map are always preserved on merge. Re-runs upsert the codemap server entry in place (e.g. add `--root ${workspaceFolder}` on VS Code when an older `.vscode/mcp.json` omitted it). Cursor and VS Code get explicit `--root` because host docs do not guarantee stdio spawn `cwd` equals the workspace folder.

## Section assembler and `*.gen.md`

`templates/agent-content/<kind>/` is a directory of section files concatenated in lexical name order (joined with a blank line). A numeric prefix (`00-`, `10-`, …) controls section order so renumbering is a file-rename, never a code edit.

`*.gen.md` files have special semantics: if a renderer is registered for the path `<kind>/<filename>` in the `RENDERERS` map (in `agent-content.ts`), the renderer's output replaces the on-disk file body at assembly time. The on-disk file still controls section ordering and carries a hand-written fallback for environments where the renderer's data source is unreachable (today: none).

Current skill section layout (each file is one topic; `topic` and `when` are stripped from full-document output):

| File                    | Topic id          | Source                                    | Updates when                                                            |
| ----------------------- | ----------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `00-overview.md`        | `overview`        | Hand-written                              | Rare (intro / CLI usage / output contract)                              |
| `10-recipes.md`         | `recipes`         | Hand-written                              | Rare (recipe aliases / suppressions / output flags)                     |
| `12-audit.md`           | `audit`           | Hand-written                              | Rare (`codemap audit` / baselines / attribution)                        |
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

## Pointer protocol and staleness detection

Every consumer-disk template carries an HTML-comment stamp:

```markdown
<!-- codemap-pointer-version: 2 -->
```

On every codemap invocation the runtime scans `<root>/.agents/{skills/codemap/SKILL,rules/codemap}.md` once and prints a single stderr nag when:

- Stamp present and `< EXPECTED_POINTER_VERSION` → "v<got>, expected v<current>".
- Stamp absent and file is "fat" (>50 lines) → treated as pre-pointer legacy.
- Stamp absent and file is short → silent (assumed user-managed override).

Cure: `codemap agents init --force` rewrites the bundled paths to current pointers. Should fire roughly once a year — only bump `EXPECTED_POINTER_VERSION` when the **shape** of the pointer file changes (frontmatter schema, fetch URI list, marker comments), not when the served content changes.

Warning goes to stderr only so `codemap skill > file.md` stays clean.

## Implementation (for contributors)

| Source                                     | Role                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`src/agents-template-path.ts`**          | **`resolveAgentsTemplateDir()`** — leaf bundled `templates/agents/` resolver; shared by init and `application/*` live-fetch without import cycles.                                                                                                                                    |
| **`src/agents-init-targets.ts`**           | **`AgentsInitTarget`** + symlink-style integration ids — shared by init and MCP registry without import cycles.                                                                                                                                                                       |
| **`src/agents-init.ts`**                   | **`runAgentsInit`**, **`upsertCodemapPointerFile`**, **`listRegularFilesRecursive`**, **`applyAgentsInitTargets`** (per-file **`copyFileSync`** / **`symlinkFilesGranular`**), **`ensureGitignoreCodemapPattern`** (writes `<state-dir>/.gitignore`), **`targetsNeedLinkMode`**.      |
| **`src/agents-init-mcp-registry.ts`**      | **`AGENTS_INIT_MCP_REGISTRY`** — paths, formats, defaults, docs URLs (source of truth for the MCP table below).                                                                                                                                                                       |
| **`src/codemap-invocation.ts`**            | PM-aware codemap CLI spawn resolution (`resolveCodemapCliInvocation`, `buildCodemapMcpSpawn`); shared with `scripts/codemap-invocation.mjs`.                                                                                                                                          |
| **`src/agents-init-mcp.ts`**               | **`applyAgentsInitMcp`**, per-file MCP upserts + post-write verify; **`--mcp`** side effect.                                                                                                                                                                                          |
| **`src/agents-init-jsonc.ts`**             | Byte-preserving JSONC member edits (`setObjectMember`, `appendToStringArray`) and tolerant `parseJsonc` for MCP/settings configs.                                                                                                                                                     |
| **`src/agents-init-interactive.ts`**       | **`@clack/prompts`** flow; calls **`runAgentsInit`**.                                                                                                                                                                                                                                 |
| **`src/cli/cmd-agents.ts`**                | Lazy-loaded from **`src/cli/main.ts`**.                                                                                                                                                                                                                                               |
| **`src/cli/cmd-skill.ts`**                 | `codemap skill` / `codemap rule` verbs — `skill` prints the topic index by default, one topic for `<topic>`, or the full document for `--full`; `rule` prints the full rule.                                                                                                          |
| **`src/application/agent-content.ts`**     | `assembleAgentContent`, `assembleSkillIndex`, `assembleSkillTopic`, `listSkillTopics` (section frontmatter declares `topic` + `when`), `RENDERERS` map, `renderRecipesSection`, `renderSchemaSection`, `checkConsumerPointers`, `maybeWarnStalePointers`, `EXPECTED_POINTER_VERSION`. |
| **`src/application/resource-handlers.ts`** | `readSkill` (index) / `readSkillFull` / `readSkillTopic` / `readRule` (MCP + HTTP resource handlers; delegate to `agent-content.ts`).                                                                                                                                                 |

Do **not** duplicate long IDE matrices, **`--force`** / pointer behavior, **`codemap-pointer`** details, section assembler shape, or pointer-version semantics in **README.md** or **packaging.md** — link **here** instead.

## Shipped agent & indexing milestones

Maintainer inventory — contracts live in [architecture.md](./architecture.md), [golden-queries.md](./golden-queries.md), and [glossary.md](./glossary.md); not duplicated on [roadmap.md](./roadmap.md).

**Wave 1–2** ([#126](https://github.com/stainless-code/codemap/pull/126)–[#138](https://github.com/stainless-code/codemap/pull/138)): MCP instructions, allowlist, WSL watch, git hooks, trace/explore/node, `agents init --mcp`, affected tests, index lock/`unlock`, parse-worker hardening, field-qualified search.

**Agent eval** ([#139](https://github.com/stainless-code/codemap/pull/139) probe + [#144](https://github.com/stainless-code/codemap/pull/144) live MCP arms + log comparison): see [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness).

**Warm-path / bootstrap** — `index_freshness` on `context` / tool metadata / HTTP headers ([#149](https://github.com/stainless-code/codemap/pull/149)); `start_here` composer ([#151](https://github.com/stainless-code/codemap/pull/151)); adaptive output budgets ([#152](https://github.com/stainless-code/codemap/pull/152)); MCP session lifecycle ([#153](https://github.com/stainless-code/codemap/pull/153); **no MCP idle timeout** — [architecture § Session lifecycle](./architecture.md#session-lifecycle-wiring)); PM-aware MCP spawn ([#154](https://github.com/stainless-code/codemap/pull/154)); safer init re-runs ([#155](https://github.com/stainless-code/codemap/pull/155)); VS Code workspace root in MCP ([#156](https://github.com/stainless-code/codemap/pull/156)); `agents init --targets` ([#158](https://github.com/stainless-code/codemap/pull/158)).

## Related

- [architecture.md](./architecture.md) — CLI chunks, layering.
- [.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md) — **`.agents/`** + **`.cursor/`** wiring, **`main`** / PR workflow.
- [why-codemap.md](./why-codemap.md) — why SQL + index for agents.
