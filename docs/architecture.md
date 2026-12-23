# Codemap — Architecture

See [documentation index](./README.md).

## Overview

A local SQLite database (`.codemap/index.db`) indexes the project tree and stores structural metadata (symbols, imports, exports, components, dependencies, CSS tokens, markers) for SQL queries instead of repeated full-tree scans.

### Runtime and database

**`src/sqlite-db.ts`:** Node uses **`better-sqlite3`**; Bun uses **`bun:sqlite`**. Same schema everywhere. **`better-sqlite3`** allows **one SQL statement per `prepare()`**; **`bun:sqlite`** accepts **multiple statements** in one `run()`. On Node, **`runSql()`** splits multi-statement strings on **`;`** and runs each fragment. Do **not** put **`;`** inside **`--` line comments** in **`db.ts`** DDL strings (naive split would break). Details: [packaging.md § Node vs Bun](./packaging.md#node-vs-bun).

**`src/worker-pool.ts`:** Bun `Worker` or Node `worker_threads`. **`src/glob-sync.ts`:** **`tinyglobby`** on both Bun and Node for include patterns ([packaging § Node vs Bun](./packaging.md#node-vs-bun)). **`src/config.ts`:** loads **`<state-dir>/config.{ts,js,json}`** (JSON read path: **`Bun.file`** on Bun, **`readFile` + `JSON.parse`** on Node — [packaging.md § Node vs Bun](./packaging.md#node-vs-bun)), then validates with **Zod** (`codemapUserConfigSchema`). Details: [User config](#user-config). State directory resolved via **`src/application/state-dir.ts`** (`resolveStateDir`); precedence `--state-dir <path>` > `CODEMAP_STATE_DIR` > `.codemap/`.

**Shipped artifact:** **`dist/`** — `package.json` **`bin`** and **`exports`** both point at **`dist/index.mjs`** ([packaging.md](./packaging.md)); tsdown also emits **lazy CLI chunks** (`cmd-index`, `cmd-query`, `cmd-agents`, …) loaded via **`import()`** from **`src/cli/main.ts`**.

## Layering

| Layer                                        | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`cli/`** (`bootstrap`, `main`, `cmd-*`)    | Parses argv; **dynamic `import()`** loads only the command chunk (`cmd-index`, `cmd-query`, `cmd-agents`) so `--help` / `version` / `agents init` avoid the indexer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **`api.ts`**                                 | Public programmatic surface: `createCodemap()`, `Codemap` (`query`, `index`), re-exports `runCodemapIndex` for advanced use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **`application/`**                           | Pure transport-agnostic engines + handlers: `run-index.ts` / `index-engine.ts` (orchestration + indexing); `query-engine.ts` (`executeQuery` / `executeQueryBatch`); `query-planner.ts` + `scoped-index.ts` + `index-coverage.ts` (scoped-index planning, application, and coverage marker); `query-baseline.ts` (`compareQueryBaseline` — shared baseline diff for CLI / MCP / HTTP); `ingest-coverage-run.ts` (`runIngestCoverageOnDb` — shared coverage ingest for CLI / MCP / HTTP); `audit-engine.ts` (`runAudit` + `resolveAuditBaselines` + `runAuditFromRef` + `makeWorktreeReindex`); `audit-worktree.ts` (sha-keyed cache + atomic populate); `context-engine.ts` (`buildContextEnvelope` + **`resolveContextBudget`**); `validate-engine.ts` (`computeValidateRows` + `toProjectRelative`); `show-engine.ts` (exact lookup + envelope builders); `search-query-parser.ts` + `search-engine.ts` + `show-search-mode.ts` (field-qualified `--query` search); `impact-engine.ts` (`findImpact` — graph blast-radius walker); `affected-engine.ts` (`resolveAffectedChangedPaths` + `executeAffectedTests` — runs the query in `affected-tests-query.ts`); `trace-engine.ts` + `output-budget.ts` (**`resolveSnippetBudget`** — adaptive snippet cap for trace; **`resolveEffectiveAnswerBudget`** — size limit of explore/node); `apply-engine.ts` (`applyDiffPayload` — substrate-shaped fix executor over the diff-json row contract); `coverage-engine.ts` (`upsertCoverageRows` core + `ingestIstanbul` / `ingestLcov` / `ingestV8` parsers; schema in [§ Schema → coverage](#schema)); `query-recipes.ts` + `recipes-loader.ts` (recipe registry); `output-formatters.ts` (SARIF + GH annotations + Mermaid `flowchart LR` with bounded-input contract); `watcher.ts` (chokidar-backed debounced reindex; pure helpers + injectable backend); `tool-handlers.ts` + `resource-handlers.ts` (transport-agnostic tool / resource handlers shared by MCP + HTTP); `mcp-server.ts` (MCP transport — stdio); `http-server.ts` (HTTP transport — `node:http`). Engines depend on `db.ts` / `runtime.ts`; **never** on `cli/`. |
| **`adapters/`**                              | `LanguageAdapter` registry; built-ins call `parser.ts` / `css-parser.ts` / `markers.ts` from `parse-worker-core`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **`runtime.ts` / `config.ts` / `db.ts` / …** | Config, SQLite, resolver, workers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`index.ts` is the package entry: re-exports the public API and runs `cli/main` only when executed as the main module (Node/Bun `codemap` binary).

### Full rebuild (parallel)

```text
  application/index-engine.ts (main thread)
    │
    ├─ collectFiles()
    │
    ├─ spawn N worker threads ──────────────────────────────────┐
    │                                                           │
    │   ┌─────────────────┐  ┌─────────────────┐       ┌───────▼───────┐
    │   │  Worker 1        │  │  Worker 2        │  ...  │  Worker N     │
    │   │  read + parse    │  │  read + parse    │       │  read + parse │
    │   │  (parse-worker)  │  │  (parse-worker)  │       │  (parse-worker)│
    │   └────────┬─────────┘  └────────┬─────────┘       └───────┬───────┘
    │            │                     │                          │
    │            └─────────────────────┼──────────────────────────┘
    │                                  │ structured results
    │                                  ▼
    ├─ resolve imports (oxc-resolver)
    │
    ├─ bulk INSERT (batched, deferred indexes, sync=OFF)
    │
    ├─ CREATE INDEX (single sorted pass)
    │
    └─ .codemap/index.db
```

### Incremental / targeted (sequential)

```text
  application/index-engine.ts (main thread)
    │
    ├─ git diff / --files
    │
    ├─ for each changed file:
    │     read → parse → resolve → INSERT
    │
    └─ .codemap/index.db
```

### Parser stack

```text
  ┌─────────────┐  ┌───────────────┐  ┌────────────┐
  │ parser.ts   │  │ css-parser.ts │  │ markers.ts │
  │ (oxc-parser)│  │ (lightningcss)│  │ (regex)    │
  └──────┬──────┘  └───────┬───────┘  └─────┬──────┘
         │                 │                 │
  ┌──────▼──────┐          │                 │
  │ resolver.ts │          │                 │
  │(oxc-resolver)│         │                 │
  └──────┬──────┘          │                 │
         └─────────────────┼─────────────────┘
                           │
                    ┌──────▼───────┐
                    │ db.ts +      │
                    │ sqlite-db.ts │
                    └──────────────┘
```

### Language adapters

**`src/adapters/types.ts`** defines **`LanguageAdapter`**: `id`, `extensions`, and **`parse(ctx)`** returning structured rows for the SQLite schema. **`src/adapters/builtin.ts`** registers **TS/JS** (oxc), **CSS** (Lightning CSS), and **text** (markers + configured extensions). **`getAdapterForExtension(ext)`** selects the first matching adapter; unknown extensions fall back to **markers-only** text indexing. Future optional packages can add adapters once a registration API exists (see [roadmap.md](./roadmap.md)).

## Key Files

| File                                                                                                                                                          | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                                                                                                                                                    | Package entry — re-exports `api` / `config`, runs CLI when main                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cli/`                                                                                                                                                        | CLI — bootstrap argv, lazy command modules, `query` / `validate` / `context` / `agents init` / index modes                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `api.ts`                                                                                                                                                      | Programmatic API — `createCodemap`, `Codemap`, `runCodemapIndex`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `application/`                                                                                                                                                | Pure transport-agnostic engines (`run-index`, `index-engine`, `query-engine`, `query-planner`, `scoped-index`, `index-coverage`, `query-baseline`, `ingest-coverage-run`, `audit-engine`, `context-engine`, `validate-engine`, `show-engine`, `search-query-parser`, `search-engine`, `show-search-mode`, `impact-engine`, `affected-engine`, `trace-engine`, `output-budget`, `apply-engine`, `coverage-engine`, `query-recipes`, `recipes-loader`, `mcp-server`, `http-server`, `watcher`)                                                                                      |
| `application/clone-detection.ts`                                                                                                                              | Token-level clone detection: suffix array + LCP over cached token streams → `clone_groups` / `clone_instances`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `worker-pool.ts`                                                                                                                                              | Parallel parse workers (Bun / Node)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `db.ts`                                                                                                                                                       | SQLite adapter — schema DDL, typed CRUD, connection management                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `parser.ts`                                                                                                                                                   | TS/TSX/JS/JSX extraction via `oxc-parser` — symbols (with JSDoc + generics + return types), type members, imports, exports, components, markers                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `extractors/clone-tokens.ts`                                                                                                                                  | Opt-in normalised token stream (second `Visitor` pass over the same AST) for clone detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `css-parser.ts`                                                                                                                                               | CSS extraction via `lightningcss` — custom properties, classes, keyframes, `@theme` blocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `resolver.ts`                                                                                                                                                 | Import path resolution via `oxc-resolver` — respects `tsconfig` aliases, builds dependency graph                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `constants.ts`                                                                                                                                                | Shared constants — e.g. `LANG_MAP`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `glob-sync.ts`                                                                                                                                                | Include globs — **`tinyglobby`** on both runtimes ([packaging § Node vs Bun](./packaging.md#node-vs-bun))                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `markers.ts`                                                                                                                                                  | Shared marker extraction (`TODO`/`FIXME`/`HACK`/`NOTE`) + `extractSuppressions` for opt-in `// codemap-ignore-{next-line,file} <recipe-id>` directives — used by all parsers                                                                                                                                                                                                                                                                                                                                                                                                      |
| `parse-worker.ts`                                                                                                                                             | Worker thread entry point — reads, parses, and extracts file data in parallel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `memory-sampler.ts`, `memory-sampler-worker.ts`                                                                                                               | Resident memory of a process and its children; the thread that samples it for `--performance`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `adapters/`                                                                                                                                                   | `LanguageAdapter` types and built-in TS/CSS/text implementations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `parsed-types.ts`                                                                                                                                             | Shared `ParsedFile` shape for workers and adapters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agents-init.ts` / `agents-init-interactive.ts` / `agents-init-mcp.ts` / `agents-init-mcp-registry.ts` / `agents-init-targets.ts` / `agents-template-path.ts` | `codemap agents init` — see [agents.md](./agents.md) (granular template + IDE writes, pointer upsert, **`--interactive`**, **`--mcp`** registry-driven JSON merge + verify-after-write, **`<state-dir>/.gitignore`** reconciler). **`agents-template-path.ts`** is the leaf bundled-template resolver (used by init + `application/agent-content` / `query-recipes` without import cycles).                                                                                                                                                                                       |
| `codemap-invocation.ts` / `scripts/codemap-invocation.mjs` / `application/version-pin.ts`                                                                     | PM-aware codemap CLI spawn resolution (`resolveCodemapCliInvocation`, `buildCodemapMcpSpawn`); TS for **`agents init --mcp`**, `.mjs` mirror for Action **`detect-pm`** — keep in sync (`scripts/codemap-invocation-sync.test.mjs`). `application/version-pin.ts` holds the shared `<state-dir>/version` path/format rules used by the TS resolver and CLI launcher; only the Action resolver passes `honorProjectPin: true`.                                                                                                                                                     |
| `cli/cmd-skill.ts`                                                                                                                                            | `codemap skill` / `codemap rule` verbs — `skill` prints the topic index by default, one topic for `<topic>`, or the full document for `--full`; `rule` prints the bundled rule markdown. See [agents.md § Live fetch surface](./agents.md#live-fetch-surface-cli--mcp--http).                                                                                                                                                                                                                                                                                                     |
| `application/agent-content.ts`                                                                                                                                | `assembleAgentContent(kind)` (full skill/rule), `assembleSkillIndex`, `assembleSkillTopic`, `listSkillTopics` (each skill section file declares `topic` + `when` frontmatter), `RENDERERS` map (`*.gen.md` dispatch), `renderRecipesSection` (live recipe catalog), `renderSchemaSection` (in-memory SQLite + `createTables()` DDL), `checkConsumerPointers` / `maybeWarnStalePointers`, `EXPECTED_POINTER_VERSION`. See [agents.md § Section assembler](./agents.md#section-assembler-and-genmd) and [§ Pointer protocol](./agents.md#pointer-protocol-and-staleness-detection). |
| `benchmark.ts` (+ `benchmark-default-scenarios.ts`, `benchmark-config.ts`, `benchmark-common.ts`)                                                             | SQL vs traditional timing; optional **`CODEMAP_BENCHMARK_CONFIG`** JSON — [benchmark.md § Custom scenarios](./benchmark.md#custom-scenarios-codemap_benchmark_config)                                                                                                                                                                                                                                                                                                                                                                                                             |
| `config.ts`                                                                                                                                                   | `<state-dir>/config.{ts,js,json}` load path, **Zod** user schema (`codemapUserConfigSchema`), `resolveCodemapConfig`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## CLI usage

**Commands and flags** (index, query, **`codemap agents init`**, **`--root`**, **`--config`**, environment): [../README.md § CLI](../README.md#cli) — **do not duplicate** flag lists here; this section only adds implementation notes. From this repository: **`bun run dev`** or **`bun src/index.ts`** (same flags).

Bundled recipe descriptions come from the first non-empty body line of `templates/recipes/<id>.md`. Write one sentence stating the returned evidence and when to use it, with the leading concept first. Keep it within 160 characters and omit the recipe id. `scripts/recipe-descriptions.test.mjs` checks the loaded bundled catalog; project recipes are outside this authoring lint.

**Query wiring:** Ad-hoc and recipe CLI SQL runs through **`printQueryResult`** in **`src/application/index-engine.ts`**, which sets **`PRAGMA query_only = 1`** before execute (parity with **`queryRows`** / **`executeQuery`**). Ad-hoc SQL on every transport opens the index **read-only** and must start with `SELECT` / `WITH` / `VALUES` / `EXPLAIN` / `PRAGMA` (**`assertAdHocSqlAllowed`** in `recipes-loader.ts`), checked before any connection opens. The allow-list is what keeps `ATTACH` and `VACUUM INTO` from opening or creating files (SQLite still runs `VACUUM INTO` on a read-only connection); the read-only handle and `query_only` are additional layers. **`--format`** outputs (SARIF, badge, …) route through **`printFormattedQuery`** → **`queryRows`** — same read-only guard. **`src/cli/cmd-query.ts`** (argv, `--recipe` / `-r` alias, **`--summary`**, **`--changed-since`**, **`--group-by`**, **`--save-baseline`** / **`--baseline`** / **`--baselines`** / **`--drop-baseline`**, **`--ci`** (aliases `--format sarif` + non-zero exit on findings + quiet)), **`src/application/query-recipes.ts`** (**`QUERY_RECIPES`** — recipe registry proxy over bundled + project-local recipes; optional **`actions: RecipeAction[]`** per recipe), **`src/cli/main.ts`** (**`--print-sql`** exits before config/DB). With **`--json`**, errors use **`{"error":"…"}`** on stdout for SQL failures, DB open, and bootstrap (same shape); **`runQueryCmd`** sets **`process.exitCode`** instead of **`process.exit`**. Friendlier "no `.codemap/index.db`" — `no such table: <X>` and `no such column: <X>` errors are rewritten in **`enrichQueryError`** to point at `codemap` / `codemap --full`. After every answer, **`src/application/recipe-notices.ts`** finds what the rows can't say (a feature is off, data is missing, a list is cut or unsafe) and gives it to the **`AnswerNotes`** as the general warning, on every transport and for every format. **`--summary`** filters output only — the SQL still executes against the index; output collapses to `{"count": N}` (with `--json`) or `count: N`. **`--changed-since <ref>`** post-filters result rows by `path` / `file_path` / `from_path` / `to_path` / `resolved_path` against `git diff --name-only <ref>...HEAD ∪ git status --porcelain` (helper: **`src/git-changed.ts`** — `getFilesChangedSince`, `filterRowsByChangedFiles`, `PATH_COLUMNS`); rows with no recognised path column pass through. **`--group-by <mode>`** (`owner` | `directory` | `package`) routes through **`runGroupedQuery`** in `cmd-query.ts` and emits `{"group_by": "<mode>", "groups": [{key, count, rows}]}` (or `[{key, count}]` with `--summary`); helpers in **`src/group-by.ts`** (`groupRowsBy`, `firstDirectory`, `loadCodeowners`, `discoverWorkspaceRoots`, `makePackageBucketizer`, `codeownersGlobToRegex`). CODEOWNERS lookup is last-match-wins (GitHub semantics); workspace discovery reads `package.json` `workspaces` and `pnpm-workspace.yaml` `packages:`. **`--save-baseline[=<name>]`** snapshots the filled query result rows to the **`query_baselines`** table inside `<state-dir>/index.db` (default `.codemap/index.db`; no parallel JSON files; survives `--full` / SCHEMA bumps because the table is intentionally absent from `dropAll()`); name defaults to `--recipe` id, ad-hoc SQL needs an explicit name. **`--baseline[=<name>]`** replays the SQL, hydrates current edit rows from disk, fetches the saved row set, and emits `{baseline:{...}, current_row_count, added: [...], removed: [...]}` (or `{baseline:{...}, current_row_count, added: N, removed: N}` with `--summary`); the counts and arrays cover the same hydrated rows. Rows compare as a multiset by canonical `JSON.stringify` (duplicate rows are tracked, not collapsed); only the edit recipe `stale-imports` compares by its `identity:` columns. It therefore ignores line moves and used-name changes. No fuzzy "changed" category in v1; baselines saved for `stale-imports` before its identity columns existed must be saved again. **`--group-by` is mutually exclusive** with both `--save-baseline` and `--baseline` (different output shapes). **`--baselines`** (read-only list) and **`--drop-baseline <name>`** complete the surface; helpers in **`src/db.ts`** (`upsertQueryBaseline`, `getQueryBaseline`, `listQueryBaselines`, `deleteQueryBaseline`). **Recipe `actions`** come once per answer, only for **`--recipe <id>`** with **`--json`** when the recipe defines them and a row uses them — programmatic `cm.query(sql)` and ad-hoc CLI SQL never carry actions. An object answer (`--group-by`, `--baseline` for the `added` rows, each gate, `affected --with-summary`) has the key `actions`. Next to a plain list they travel like the other **`AnswerNotes`** (**`src/application/answer-notes.ts`**, the one place for what belongs to an answer and not to a row: graph warning, general warning, affected summary, actions): **`mcpNotes`** gives content blocks (`@codemap/actions`), **`httpNotes`** headers (`X-Codemap-Actions`, shortened above 8 KiB), **`stderrNotes`** lines on stderr. A row with its own `actions` column keeps it. `trace`, `explore` and `node` carry no actions: those of their recipes only point to the snippets that the answer already has. Shipped **`templates/agents/`** documents **`codemap query --json`** as the primary agent example ([README § CLI](../README.md#cli)).

**Output formatters:** **`src/application/output-formatters.ts`** — pure transport-agnostic; **`formatSarif`** emits SARIF 2.1.0 (auto-detected location columns: `file_path` / `path` / `to_path` / `from_path` priority + optional `line_start` / `line_end` region; `rule.id = codemap.<recipe-id>` for `--recipe`, `codemap.adhoc` for ad-hoc SQL; aggregate recipes without locations → `results: []` + stderr warning); **`formatAuditSarif`** emits the audit-shaped variant — one rule per delta key (`codemap.audit.<key>-added`), one result per `added` row at severity `warning`; `removed` rows excluded (SARIF surfaces findings, not cleanups); location-only rows fall back to `"new <key>: <uri>"` messages; **`formatAnnotations`** emits `::notice file=…,line=…::msg` GitHub Actions workflow commands (one line per locatable row; messages collapsed to a single line because the GH parser stops at the first newline); **`formatCodeClimate`** emits a GitLab Code Quality JSON array (`severity: minor` flat in v1; stable SHA-256 fingerprints from recipe id + path + line + check name + row message (`lines.begin` falls back to `1` when `line_start` absent)); **`formatBadge`** / **`formatBadgeJson`** emit a single-line markdown summary (`codemap: N issues` / `codemap: clean`) or `codemap-badge/v1` JSON (`--badge-style json` / MCP `badge_style`) from locatable-row count — agents triage via JSON rows, not badge severity; **`formatMermaid`** emits a `flowchart LR` from `{from, to, label?, kind?}` rows with a hard `MERMAID_MAX_EDGES = 50` ceiling — unbounded inputs reject with a scope-suggestion error naming the recipe + count + `LIMIT` / `--via` / `WHERE` knobs (auto-truncation deliberately out of scope; would be a verdict masquerading as output mode); **`formatDiff`** emits read-only unified diff text from `{file_path, line_start, before_pattern, after_pattern}` rows; **`formatDiffJson`** emits structured `{files, warnings, summary}` hunks for agents. Diff formatters read source files at format time and surface `stale` / `missing` flags when the indexed line no longer matches. Wired into both **`src/cli/cmd-query.ts`** (`--format <text|json|sarif|annotations|mermaid|diff|diff-json|codeclimate|badge>`; `--format` overrides `--json`; formatted outputs reject `--summary` / `--group-by` / baseline at parse time) and the MCP **`query`** / **`query_recipe`** tools (`format: "sarif" | "annotations" | "mermaid" | "diff" | "diff-json" | "codeclimate" | "badge"` with the same incompatibility guard). Per-recipe `sarifLevel` / `sarifMessage` / `sarifRuleId` overrides via frontmatter on `<id>.md` deferred to v1.x.

**Validate wiring:** **`src/cli/cmd-validate.ts`** (argv + render) + **`src/application/validate-engine.ts`** (engine — **`computeValidateRows`** + **`toProjectRelative`**). `computeValidateRows` is a pure function over `(db, projectRoot, paths)` returning `{path, status}` rows where `status ∈ stale | missing | unindexed | rejected` (`rejected` + optional `reason`: `path escapes project root` | `path escapes via symlink` | `path resolves outside project root` — `readUtf8WithinProjectRoot` re-checks via `realpath` immediately before read; hardlinks to outside files keep an in-root pathname and are a documented local-trust boundary). Path keys are always project-relative POSIX paths (`toProjectRelative`). CLI wraps it with read-once-and-print + exits **1** on any drift (git-status semantics). Path normalization: **`toProjectRelative`** converts CLI input to POSIX-style relative keys matching the `files.path` storage format (Windows backslash → forward slash); same convention as `lint-staged.config.js`. Also reused by `cmd-show.ts` / `cmd-snippet.ts` and the MCP show/snippet handlers — single canonical implementation.

#### Ephemeral runs

**`codemap query --ephemeral`** and **`createCodemap({ ephemeral: true })`** run the same schema, pragmas, index pipeline, and recipes against SQLite's anonymous in-memory database, and leave **`<state-dir>/`** untouched. Mechanics:

- **Config is the single switch.** `resolveCodemapConfig(root, user, { ephemeral: true })` sets `databasePath: ":memory:"` and `ephemeral: true` on the resolved config (ephemeral wins over the user-config `databasePath` escape hatch). `isEphemeralMode()` in **`src/runtime.ts`** reads it, and `resetCodemapForTest` clears it with the rest of the runtime.
- **One handle, keyed to the config.** **`src/db.ts`** keeps a module-level in-memory handle alongside the config object it was opened for, plus that handle's own build state (one `built` flag). `openDb()` / `openReadonlyDb()` return it in ephemeral mode (a second `:memory:` open would be a second, empty database — the alias is what keeps index and query on one snapshot), and `openCodemapDatabase(":memory:")` is the ordinary open path, so pragmas, migrations, and schema functions match a persist run. `closeDb()` on that handle resets `PRAGMA query_only` instead of closing it, and `openReadonlyDb()` sets that pragma on the way out — the read seam itself enforces read-only, so a reader that sets no pragma of its own (`readIndexFreshness`) cannot write either: callers still own their open/close, the run owns the lifetime, and `closeEphemeralDatabase()` (CLI end-of-run, `Codemap#close()`, test reset) is the only real close — it drops the handle **and** its build state together, so "index is built" can never outlive the database it describes. `isEphemeralIndexBuilt()` compares the handle's config to the current one, so a same-root re-init reports **not built** until the new handle is built; nothing ever certifies a handle a reader is not about to get.
- **One operation at a time.** **`src/application/ephemeral.ts`** owns the only concurrency control: `runExclusive(fn)` chains every ephemeral operation into one process-wide promise chain, in call order, and the tasks themselves do not re-check state. The entry points are `Codemap#queryAsync` (build-if-needed **and** the read, as one task), `Codemap#index`, `Codemap#gate` (which builds like `queryAsync` when the handle holds none, instead of reporting the not-built refusal, and refuses a gate set that would snapshot the base before that build), `Codemap#close`, a same-root `createCodemap({ ephemeral: true })` re-init (queued, so a new config cannot replace the handle a running operation owns), the `ensureEphemeralIndex` first-use build, and the CLI's `query --ephemeral` run (`runQueryCmd`). `ensureEphemeralIndexInOperation` / `runEphemeralIndexInOperation` are the in-task forms those callers use, so a task never waits on itself. A build inside the queue either completes or rejects, so "shares the in-flight run" bookkeeping is gone: a queued operation sees the finished build, not a promise. A mutating run clears the `built` flag before its first statement and sets it only on success, so the flag doubles as the mid-rebuild guard: a failed rebuild leaves the handle unbuilt and the next reader (queued or synchronous) rebuilds instead of trusting partial rows. Quiet is load-bearing: index progress goes to stdout and would corrupt `--json` rows; the CLI prints its own one-line report on stderr. `readPreparedQuery` already short-circuits `databasePath === ":memory:"` (no auto-index, no freshness envelope), so the memory index is always built explicitly — an ephemeral run never reads the persistent index even when one exists — and `readIndexFreshness()` reads the shared handle through `openReadonlyDb()` in this mode, answering `null` instead of describing a fresh, empty `:memory:` database or a handle a run is rewriting.
- **The synchronous read cannot queue.** `Codemap#query()` works in ephemeral mode only when the handle is built and no operation is queued or running; otherwise it throws `EPHEMERAL_NOT_BUILT_MESSAGE` ("use queryAsync() in ephemeral mode"). `close()` closes immediately when the queue is idle, so that error still describes the state after `close()`, and queues behind the current operation otherwise — a `close()` issued after `index()` lets the run finish instead of pulling the connection out from under it. `close()` stays synchronous and fire-and-forget; **`Codemap#closeAsync()`** returns that queued close, so a failure is reported to the caller instead of being dropped, and a queued `close()` failure never surfaces as an unhandled rejection.
- **Every state-dir writer is gated**, by config (`context.config.ephemeral`) or by `isEphemeralMode()`: the bootstrap reconcilers (`ensureStateGitignore`, `ensureStateConfig` — `src/cli/bootstrap-codemap.ts`), the cross-process index lock (`withIndexLock` in **`src/application/run-index.ts`**), the parse-failure log (`appendIndexError` in **`src/application/error-log.ts`**), and recipe recency (`tryRecordRecipeRun` in **`src/application/recipe-recency.ts`**). `runCodemapIndexIfNeeded` has no ephemeral branch: `readPreparedQuery` returns before it for `:memory:` and the memory index belongs to the ephemeral queue, so the seam throws `EPHEMERAL_NOT_BUILT_MESSAGE` instead of touching a handle it does not own. The sha-keyed audit cache is refused rather than gated: **`withWorktreeSnapshot`** and **`populateWorktreeAndUse`** (`src/application/audit-worktree.ts`) both return an `ephemeral-refused` error — the wrapper before a cache hit is used, the writer before anything is created — so neither a read nor a write of `<state-dir>/audit-cache/` can happen. That covers both snapshot callers — **`codemap audit --base`**, **`Codemap#gate({ base })`** / `codemap gate --base` with an `introduced`-scoped gate — and the exported `populateWorktree` helper; the gate refusal names the combination and the configured state dir (`getStateDir()`), not a hard-coded `.codemap/`. It covers only the snapshot path: `requiresBaseSnapshot` / `assertBaseSnapshotGateAllowed` (`src/application/gate-engine.ts`) refuse an `introduced`-scoped gate before `resolveMergeBase` / `getFilesChangedSince`, so it starts no git process, while a `changed`-scoped gate with `--base` only filters the live index and still evaluates in ephemeral mode. `Codemap#gate` applies the same refusal before its in-memory build, so a refused request never pays for a whole index. The CLI's `query --ephemeral` run also validates its ad-hoc SQL (`assertAdHocSqlAllowed` + the single-statement check) before the in-memory build, so a non-read statement costs one scan, not an index. Baseline flags (`--save-baseline` / `--baseline` / `--baselines` / `--drop-baseline`) and the DB-free flags (`--print-plan` / `--print-sql`) are refused at parse time, together with `--no-auto-index`; every refusal follows the existing `parseQueryRest` pattern, and `runQueryCmd` re-applies the `--no-auto-index` / baseline refusals for programmatic callers that never reach the parser.
- **Acceptance shape:** `src/cli/cmd-query-ephemeral.test.ts` snapshots the whole state dir (files, dotfiles, directories, WAL/SHM sidecars, `audit-cache/`) before and after and asserts parity of recipe and ad-hoc rows between a normal and an ephemeral run on `fixtures/minimal`. `src/api-ephemeral.test.ts` covers the handle lifecycle and the queue: a CLI-style close discards the build marker, `Codemap#index()` then `queryAsync()` indexes once, concurrent first queries share one build, `index_freshness` describes the in-memory index, a query issued before `index()` still answers, `close()` queued behind `index()` lets the run finish, `closeAsync()` reports that queued close, a throwing close is never an unhandled rejection, a batch of concurrent queries and runs all succeed over one build, `query()` refuses while a run is in flight, `gate()` builds a fresh in-memory handle, a read opened through `openReadonlyDb()` cannot write, `runCodemapIndexIfNeeded` refuses in ephemeral mode, a same-root re-init queues behind the build instead of replacing the handle, an `introduced`-scoped gate is refused before any git process starts and before the in-memory build, a `changed`-scoped gate with `--base` still evaluates, and a persistent `createCodemap()` after an ephemeral one throws.
- **Ephemeral is process-wide, and the mode is fixed at first init.** The guards live in **`initCodemap`** (`src/runtime.ts`), so every entry point that installs a config — `createCodemap`, `bootstrapCodemap` (CLI / MCP / HTTP boot), and the servers' own init — gets them: `createCodemap()` **without** `ephemeral: true` throws while the process is ephemeral, a persistent process cannot enter ephemeral mode, and an ephemeral process that asks for a different root throws `this process is already in ephemeral mode for <root>` (ephemeral state — one in-memory handle, one build marker — is one root per process). `bootstrapCodemap` keeps the current mode when its flag is absent instead of falling back to the on-disk index. Either mode needs a fresh process to change.

#### Audit wiring

**`src/cli/cmd-audit.ts`** (argv, `--baseline <prefix>` auto-resolve sugar, `--<key>-baseline <name>` per-delta explicit overrides, `--base <ref>` git-ref baseline, `--format <text|json|sarif>`, `--json` (= `--format json` shortcut), `--ci` (aliases `--format sarif` + non-zero exit on additions), `--summary`, `--no-index`) + **`src/application/audit-engine.ts`** (delta registry + diff). SARIF emit goes through `output-formatters.ts`'s `formatAuditSarif` — one rule per delta key (`codemap.audit.<key>-added`), one result per `added` row at severity `warning`. Mirrors the `cmd-audit.ts ↔ audit-engine.ts` seam — CLI parses + dispatches; engine does the diff. **`runAudit({db, baselines})`** iterates the per-delta baseline map; deltas absent from the map don't run. Each entry in **`V1_DELTAS`** pins a canonical SQL projection (`files`: `SELECT path FROM files`; `dependencies`: `SELECT from_path, to_path FROM dependencies`; `deprecated`: `SELECT name, kind, file_path FROM symbols WHERE doc_comment LIKE '%@deprecated%'`) plus a `requiredColumns` list. **`computeDelta`** validates baseline column-set membership, projects baseline rows down to the canonical column subset (extras dropped — schema-drift-resilient), runs the canonical SQL via the caller's DB connection, and set-diffs via the existing **`src/diff-rows.ts`** multiset helper (shared with `query --baseline`). Each emitted delta carries its own **`base`** metadata so mixed-baseline audits (e.g. `--baseline base --dependencies-baseline override`) are first-class. **`runAuditCmd`** runs an auto-incremental-index prelude (`runCodemapIndex({mode: "incremental", quiet: true})`) before the diff so `head` reflects the current source — `--no-index` opts out for frozen-DB CI scenarios. **`--ci`** provides the shipped CI exit-code path by setting `process.exitCode = 1` when additions exist; verdict thresholds remain deferred. **`resolveAuditBaselines({db, baselinePrefix, perDelta})`** composes the baseline map: auto-resolves `<prefix>-<delta-key>` for slots that exist (silently absent otherwise) and lets per-delta flags override individual slots. **`--base <ref>` (shipped):** **`runAuditFromRef({db, ref, perDeltaOverrides, projectRoot, reindex})`** materialises the ref via **`application/audit-worktree.ts`** — `git rev-parse --verify "<ref>^{commit}"` → resolved sha → cache lookup at `<projectRoot>/.codemap/audit-cache/v<schema>-<sha>/`. Cache miss: per-pid temp dir (`.tmp.<sha>.<pid>.<ts>`) receives `git archive --format=tar <sha>` piped into `tar -xf -`; the injected `reindex` callback (`makeWorktreeReindex` in production — passes the extracted tree’s resolved config and resolver to `runCodemapIndex` for a full rebuild) writes `.codemap/index.db` inside, then POSIX `rename` claims the final `v<schema>-<sha>/` slot. **Atomic populate** — concurrent processes resolving the same sha race-safely without lock files (loser's rename fails with EEXIST → falls through to cache hit). Eviction: hardcoded LRU 5 entries / 500 MiB; `rm -rf` removes each victim; orphan `.tmp.*` dirs older than 10 min get swept too. Per-delta `base` metadata gains a discriminator: existing baseline-source remains `{source: "baseline", name, sha, indexed_at}`; new ref-source is `{source: "ref", ref, sha, indexed_at}`. **`--base` attribution (shipped):** after multiset diff, each `added` row on ref-sourced deltas carries **`attribution: introduced | inherited`** — `findingKey(row, spec)` (`JSON.stringify` of projected `requiredColumns`) compared against the merge-base key set; `introduced` = key absent at base, `inherited` = key present (e.g. multiset surplus). Baseline-prefix audits omit attribution. **`collapseAuditEnvelopeForSummary`** (shared by CLI / MCP / HTTP) adds `added_introduced` / `added_inherited` per delta when `summary: true` and `base.source === "ref"`. `--base` is mutually exclusive with `--baseline <prefix>` (parser + handler both guard); composes orthogonally with per-delta `--<key>-baseline name` overrides. Hard error on non-git projects (`existsSync(<root>/.git)` check before any spawn). All git spawns in `audit-worktree.ts` strip inherited `GIT_*` env vars so a containing git operation (e.g. running codemap inside a husky hook) doesn't route archive calls at the wrong index.

**PR-comment wiring:** **`src/cli/cmd-pr-comment.ts`** (argv — `<input-file>` (or `-` for stdin) + `--shape audit|sarif` + `--json`) + **`src/application/pr-comment-engine.ts`** (engine — `renderAuditComment` / `renderSarifComment` / `detectCommentInputShape`). Renders an audit-JSON envelope or SARIF doc as a markdown PR-summary comment; designed for surfaces SARIF→Code-Scanning doesn't cover (private repos without GHAS, aggregate audit deltas without `file:line` anchors, bot-context seeding). Output: bare markdown by default; `--json` envelope `{markdown, findings_count, kind}` for action.yml steps. Audit-mode groups by delta with `<details>` sections (added + removed); SARIF-mode groups by `ruleId`. Lists >50 entries collapse to `… and N more`. v1.0 ships the (b) summary-comment shape; (c) inline-review comments deferred per Q4 of [`plans/github-marketplace-action.md`](./plans/github-marketplace-action.md).

#### Context wiring

**`src/cli/cmd-context.ts`** (argv + render) → **`handleContext`** in **`tool-handlers.ts`** → **`src/application/context-engine.ts`** (engine — **`buildContextEnvelope`**, **`classifyIntent`**, **`composeStartHere`**, **`resolveContextBudget`**, **`buildCodebaseMap`**, **`computeMapId`**, **`buildCliEntryHints`**, `ContextEnvelope` type). `buildContextEnvelope` composes the JSON envelope from existing recipes (budget-capped **`start_here.hub_leaders`** via **`resolveContextBudget(file_count)`**), intent-scoped `sample_markers`, `QUERY_RECIPES` catalog, **`start_here`** (inline `index-summary`, intent-ranked `query_recipe` cards, hub leaders with exported-symbol signatures — optional one-line **`include_snippets`** via CLI `--include-snippets` or MCP/HTTP `include_snippets`, path-contained disk reads with `stale`/`missing` flags), optional **`map_id`** + **`codebase_map`** (hub paths from `start_here.hub_leaders` + static codemap CLI/MCP routing hints from **`src/outcome-aliases.ts`** and session-start MCP tools — not app runtime entry files), and **`index_freshness`** via **`src/application/index-freshness.ts`**, plus top-level **`resolution_coverage`** (same snapshot as **`index_freshness.resolution_coverage`** — see [§ Import resolution](#import-resolution--resolverts-oxc-resolver)). **`map_id`** is the first 16 hex chars of `hashContent(JSON.stringify(canonical))` over sorted `hub_paths`, `index_summary`, `schema_version`, `file_count`, and `last_indexed_commit` — agents compare ids across sessions without re-fetching full **`start_here`**. Debug `--for` / MCP `intent` biases markers toward FIXME/TODO kinds; whitespace-only intent is treated as no intent on all transports. **`classifyIntent`** maps free text to `refactor | debug | test | feature | explore | other`; **`start_here.classified_as`** is `"default"` when no intent is supplied. Hub-leader **`include_snippets`** one-liners share the adaptive **`signature_max_chars`** cap. **`--compact`** drops `sample_markers`, `start_here`, `map_id`, and `codebase_map` and emits minified JSON (non-compact pretty-prints with 2-space indent). **`--no-codebase-map`** / MCP/HTTP `include_codebase_map: false` omits `map_id` and `codebase_map` while keeping `start_here`. Whitespace-only `--for` values are rejected at CLI parse time. **`include_snippets`** is a no-op when **`compact: true`**. MCP **`runMcpServer`** appends a short auto-generated codebase-map block (`map_id` + top three hub paths) to initialize **`instructions`** after bootstrap. Product-shape constraint: [No split-brain incremental index](./roadmap.md#floors-v1-product-shape).

**Impact wiring:** **`src/cli/cmd-impact.ts`** (argv — `<target>` + `--in <path>` + `--direction up|down|both` + `--depth N` + `--via dependencies|calls|imports|all` + `--limit N` + `--summary` + `--json`; bootstrap absorbs `--root`/`--config`) + **`src/application/impact-engine.ts`** (engine — `findImpact({db, target, direction?, via?, depth?, limit?, inPath?})`). Pure transport-agnostic walker over the calls + dependencies + imports graphs; **`--via calls`** walks parse-resolved calls and `creates` links (`CALL_GRAPH_SQL` — excludes callback-synthesis heuristics unless consumers query `calls` rows with `provenance = 'heuristic'`); CLI / MCP / HTTP all dispatch the same engine function via `tool-handlers.ts`'s `handleImpact` (MCP/HTTP `in` arg). Target auto-resolves: contains `/` or matches `files.path` → file target; otherwise symbol (case-sensitive). **Homonym symbols** (`matched_in.length > 1`): unscoped walks start from every definition; `--in` / MCP `in` filters `matched_in` via show-engine prefix/exact rules — no match → empty `matches` + `skipped_scope`. Walks compatible backends per resolved kind: **symbol** → `calls` (a caller is its `caller_symbol_id`, or name and file without one; a call reaches its `callee_symbol_id`, and by name only as far as the glossary's `impact` entry says); **file** → `dependencies` (`from_path` / `to_path`) + `imports` (`file_path` / `resolved_path`, `IS NOT NULL` filter). `--via <b>` overrides; mismatched explicit choices land in `skipped_backends` (no error — agents see why their backend selection yielded fewer rows than expected). One breadth-first walk per (direction, backend) combo, one query per level, visiting each node once at its shortest depth (a recursive CTE follows every path instead, which grows exponentially on dense graphs); JS-side merge + dedup by `(direction, kind, name?, file_path, line_start?)` keeping the shallowest depth. `--depth 0` uses an unbounded sentinel (`UNBOUNDED_DEPTH_SENTINEL = 1_000_000`); the walk ends when no unvisited node is left, or after the level that reaches `--limit`. Termination reason classification: `limit` (truncated) > `depth` (any node sat at the cap) > `exhausted`. Result envelope: `{target, direction, via, depth_limit, matches: [{depth, direction, edge, kind, name?, file_path, line_start?}], summary: {nodes, max_depth_reached, by_kind, terminated_by}, skipped_backends?, skipped_scope?, via_base?, possible_calls?}`. For a member, `via_base` names the members of base classes and interfaces it stands in for; their callers get the edge `called_via_base`, at every depth. `possible_calls` counts the member calls with that last name that have no definition. `--summary` blanks `matches` (transport bandwidth saver) but preserves `summary.nodes` so CI gates (`jq '.summary.nodes'`) still see the count. SARIF / annotations not supported (graph traversal, not findings — the parser accepts the flag combos but the engine only emits JSON).

**Affected wiring:** **`src/cli/cmd-affected.ts`** (argv — positional paths / `--stdin` / `--changed-since <ref>` / `--params test_glob|max_depth|test_glob_only` + `--test-glob-only` + `--no-auto-index` + `--json` + `--with-summary`; bootstrap absorbs `--root`/`--config`; runs through `readPreparedQuery` with `affectedTestsScope`, so an unindexed repo is answered from a scoped index and the partial coverage is reported on stderr, while `--no-auto-index` keeps the run read-only — the existing index answers, an uncovered partial index refuses, a missing index is reported — see [§ Scoped indexing](#scoped-indexing)) + **`src/application/affected-engine.ts`** (engine — `resolveAffectedChangedPaths` + `executeAffectedTests` + `summarizeAffected`; runs `AFFECTED_TESTS_SQL` from `application/affected-tests-query.ts`). CLI / MCP / HTTP dispatch the same engine via `tool-handlers.ts`'s `handleAffected` (MCP/HTTP) and `runAffectedCmd` (CLI), both through `readPreparedQuery` with that scope — so MCP/HTTP answer from a scoped index on an unindexed repo and refresh a stale index before answering, like the CLI. Path precedence: explicit paths (CLI positional / MCP `paths` array) → CLI `--stdin` → git vs `changed_since` / `HEAD` (`paths: []` on MCP/HTTP skips git). Result envelope: JSON array of `{test_path, impact_depth, package_fallback?}`, with the recipe's `actions` next to it — file paths only; CI composes the runner command. An import of an own package that has no edge to its source (`package-fallback.ts`, over the packages that `own-packages.ts` finds in the manifests above a file) makes the importer depend on the whole package. `walkAffected` walks an `ImportGraph` with that rule and adds the tests that no followed import leads to; rows from followed imports stay as the recipe returned them. A full index supplies the graph from its tables. A scoped index holds only the followed closure, so there the graph comes from the files on disk (`import-scan.ts`): it parses the imports of the files that the walk reaches, without indexing them, and gives the same answer. `summarizeAffected` builds the completeness summary (`tests`, `max_depth_reached`, `terminated_by`, `coverage`) for all three transports: CLI `--with-summary` prints `{matches, summary}`, MCP appends an `@codemap/affected_summary` block, HTTP sets `X-Codemap-Affected-Summary`. It walks one hop past `max_depth` to see whether a file was left, so `--with-summary` plans a scoped index one hop deeper too.

**Trace / explore / node wiring:** **`src/cli/cmd-composers.ts`** (argv — `trace` / `explore` / `node`; bootstrap absorbs `--root`/`--config`) + **`src/application/trace-engine.ts`** (engine — `executeCallPath` recipe composer + `composeTraceResult` / `composeExploreResult` / `composeNodeResult`) + **`src/application/output-budget.ts`** (size limits). MCP/HTTP dispatch via `tool-handlers.ts`'s `handleTrace` / `handleExplore` / `handleNode`; CLI dispatches the same handlers via `cmd-composers.ts`. **`trace`** → `call-path` recipe (Moat-A: no heuristic `calls`; see `calls.provenance`) + disk snippets per hop (cross-file symbol lookup); `budget_chars` limits the source only, 15k / 10k / 6k by file count (`truncation.snippets`; `snippets_skipped_reason` on dependency hops). **`explore`** / **`node`** → **`findWalkedImpact`** from `impact-engine.ts`, so callers and callees are those of `impact`; each node is completed with its definition (kind, place, signature), followed by up to 20 files per direction from `dependencies`. `budget_chars` limits the whole answer, 45k / 30k / 18k by file count: `node` gives a quarter to the definitions, rows get up to two thirds, source the rest. Callers and callees, and the names of an `explore`, take turns, so a cut hits all alike. `truncation` names the cut lists and `truncation.message` the counts. **`tryRecordRecipeRun`** at orchestration only (`call-path` on trace success).

**Query batch / file / schema / symbols wiring:** **`src/cli/cmd-query-batch.ts`** (argv — `query batch [--stdin | --file]`; JSON body validated with `queryBatchArgsSchema`) + **`handleQueryBatch`** in **`tool-handlers.ts`**. **`src/cli/cmd-resource.ts`** (argv — `file <path>` / `schema` / `symbols <name>`) + **`buildFileRollup` / `buildSchemaCatalog` / `buildSymbolLookup`** exported from **`resource-handlers.ts`** (same payloads as `codemap://files/{path}` / `codemap://schema` / `codemap://symbols/{name}`).

**Apply wiring:** **`src/cli/cmd-apply.ts`** (argv — see [§ Apply — input modes, transport, and policy](#apply--input-modes-transport-and-policy)) + **`src/application/apply-run.ts`** (orchestration — recipe / rows / diff-input / fixpoint / git commit) + **`src/application/apply-engine.ts`** (engine — `applyDiffPayload`). The transport-agnostic engine consumes rows with `file_path`, `line_start`, `before_pattern`, `after_pattern`, optional `column_start` (0-based, addresses the exact occurrence) and optional `if_hash`. **Phase 1** resolves the root and each target through their real paths, including the deepest existing ancestor for a missing target. It rejects absolute paths, escapes through directory symlinks, leaf symlinks, and any lexical or resolved `.git` component. It reads each canonical target at most once and compares the source SHA-256 with `if_hash` when supplied, or with `files.content_hash` when available; a file that is not valid UTF-8 is refused with conflict reason `file is not valid UTF-8` before any write, while a UTF-8 BOM is preserved. Recipe rows and indexed hashes come from the same SQLite snapshot. **Evidence anchors ([#341](https://github.com/stainless-code/codemap/issues/341)):** a row that carries `evidence_hash` (a [decision-surface](#decision-surface-signal-ids-and-evidence-hashes) row) is recomputed with the same `computeEvidenceHash` / cited-column rules `query --surface` used — the row's own columns (positions and the anchor columns excluded) plus `files.content_hash` for every path it cites — and refused when the result no longer matches: `evidence stale` (the index moved under the row), `evidence unverifiable` (no index to check against), `invalid evidence_hash` (not a 64-hex digest). The file hashes come from the index rather than the working tree on purpose: the `if_hash` / `files.content_hash` check above already refuses a target that drifted on disk, so this check owns "the index itself moved" (a reindex after an edit, rows carried across index revisions). The refusal is an ordinary phase-1 conflict — Q2 (c) all-or-nothing applies unchanged, so one stale row refuses the run and nothing is written — with `signal_id` on the conflict and a payload-level `hint` telling the caller to re-run the recipe and apply the fresh rows. `--rows` accepts a surface row verbatim (columns under `row`, anchor beside it) or the flattened form (`{...row, signal_id, evidence_hash}`); a row without `evidence_hash` is read exactly as before, and recipe / `--diff-input` rows never carry one. The engine checks the target line for `before_pattern`, resolves each row to a column span through `src/line-edits.ts` (explicit `column_start`, else the leftmost occurrence no earlier row on that line owns), and reports `duplicate edit on same line` only when a row has no distinct span left — several rows on one line are normal. It collects conflicts per row before deciding whether to write. **Phase 2** (gated on `!dryRun && conflicts.length === 0`) re-splits the cached source on raw `"\n"` (preserves CRLF as trailing `\r` per line; rejoining with `"\n"` round-trips losslessly), applies each file's edits line by line, right-to-left across that line's claimed columns (`applyLineClaims`), so a longer replacement never shifts an offset still pending, writes to a sibling temp path (`<file>.codemap-apply-<rand>.tmp`), then `renameSync` into place — POSIX-atomic per file; concurrent readers see either pre-rename or post-rename content, never a torn write. **Q2 (c) all-or-nothing (semantic)**: any phase-1 conflict aborts phase 2 entirely before any file is touched. Phase-2 I/O failures (`writeFileSync` / `renameSync`) are NOT transactional across files — per-file atomicity holds (temp + rename), but a crash on file N leaves files `1..N-1` already renamed with no rollback; cross-file rollback would require pre-write backups + restore-on-throw and is deferred to a future PR. **Q6 gate**: TTY no `--yes` → phase-1 preview + `Proceed? [y/N]` prompt on stderr (default-N, `node:readline/promises`); TTY `--yes` → no prompt; non-TTY (CI / agents / MCP) without `--yes`/`--dry-run` rejected with stderr message. `--dry-run` + `--yes` mutually exclusive (parse-time error). MCP/HTTP transports require `yes: true` for the write path — there's no prompt to fall back on; `dry_run + yes` rejected as mutually exclusive. Result envelope (Q5; identical across modes): `{mode: 'dry-run'|'apply', applied: bool, files: [{file_path, rows_applied, warnings?}], conflicts: [{file_path, line_start, before_pattern, actual_at_line, reason, signal_id?}], summary: {files, files_modified, rows, rows_applied, conflicts, files_with_conflicts}, hint?, skipped_uses?}`; `hint` appears only when a row was refused over stale evidence; `skipped_uses` appears only on `migrate-deprecated`, `migrate-jsx-prop` and `migrate-import-source` runs (`src/application/migrate-check.ts`, which also refuses a run whose names make no sense) and on `rename-preview` runs (`src/application/rename-skipped.ts` parses the files that can hold a module object — namespace and dynamic imports, `require`, mocks, `declare module` — and reports by file and line each use that got no edit row, plus JSDoc types in edited files, places a filter left out and files with a syntax error; it never edits and never fails the run); fixpoint runs add `passes` + `terminated_by` (see below). `applied: true` only when `mode === 'apply'` AND zero conflicts AND at least one row applied. Q7 idempotency: re-running on already-applied code reports a content hash or line conflict. The user re-runs `codemap` to refresh the index → next run produces 0 rows (recipe finds nothing to rename) → vacuous clean apply. **Same-line edits (column-addressed):** one row edits one occurrence; several rows may target one line. Phase 1 resolves each row's span through `src/line-edits.ts` — the row's `column_start` only at that exact column (a present `column_start` that is not a non-negative integer is refused as `invalid column_start`, a stale column is `line content drifted`, never a scan to another occurrence), otherwise the leftmost occurrence no earlier row on that line owns. A row whose every candidate span is already owned (identical or genuinely overlapping) is refused with `duplicate edit on same line`, so an ambiguous row set never edits the wrong occurrence and Q2 (c) still holds. Phase 2 rewrites each line right-to-left across its claims (`applyLineClaims`), keeping every pending offset valid. `buildDiffJson` groups rows per `(file_path, line_start)` and runs the same helper, emitting one hunk per line whose `ambiguity_count` counts only occurrences no row claimed — preview and execution stay in lockstep. SARIF / annotations not supported (write action, not findings). TOCTOU: phase-1 reads through `sourceCache`; phase-2 transforms the cached source and writes — the gap between read and rename is a deliberate v1 simplification (apply isn't adversarial). Per Q10, only `application/apply-run.ts` may import `applyDiffPayload` for production execution; `cli/cmd-apply.ts` and `application/tool-handlers.ts` call `apply-run` orchestration only (type-only imports from `apply-engine.ts` are fine). Re-runnable forbidden-edge query at [§ Boundary verification — apply write path](#boundary-verification--apply-write-path).

#### Apply — input modes, transport, and policy

Three **mutually exclusive** CLI entry shapes; all converge on `applyDiffPayload` after row materialisation:

| Mode       | CLI                                              | MCP / HTTP                                                                                        | Policy gates                                                                                                        |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Recipe** | `codemap apply <recipe-id> [--params k=v[,k=v]]` | `apply` — `{recipe, params?, dry_run?, yes?, force?, until_empty?, max_passes?, commit_message?}` | `auto_fixable` + `apply.autoApplyRecipes` + `--force` (recipe-only)                                                 |
| **Rows**   | `codemap apply --rows -` or `--rows <file.json>` | `apply_rows` — `{rows, dry_run?, yes?}`                                                           | None — caller owns row trust                                                                                        |
| **Diff**   | `codemap apply --diff-input <file>`              | `apply_diff_input` — `{diff_text, dry_run?, yes?, commit_message?}`                               | None — `parseUnifiedDiffToRows` validates context; exact equal-line replacements or refuses with a `git apply` hint |

**Diff input and row validation:** `parseUnifiedDiffToRows` translates only existing-line replacements whose contiguous `-`/`+` blocks have equal counts, with matching context validated in hunk order against the evolving file, unchanged CRLF/LF endings and final-newline state, identical old/new hunk positions, and the context lines `git apply` requires; overlapped or context-less hunks are refused. Quoted Git paths are decoded (including non-BMP characters), preamble text before the first file is ignored, a blank line inside a hunk is an empty context line, and extra hunk-body lines after a header's counts or malformed `@@` headers are refused. Replacing a blank line is refused because `before_pattern` cannot be empty. Insertions, deletions, newline changes, new or deleted or renamed files, mode changes, binary diffs, `.git`-segment paths, and non-diff text are refused before any write; hunk refusals name the file, hunk and a `git apply` hint, file-level refusals name the file, and non-diff input names none. `--rows` (CLI and MCP/HTTP) validates row shape before the engine — missing fields, `line_start: 0`, empty `before_pattern`, a CLI anchored row without `evidence_hash`, or an empty array are refused rather than skipped, and CLI errors name the field. CLI `--rows` and `--diff-input` inputs are decoded as UTF-8 fatally, so a non-UTF-8 input file is refused before parsing.

**Fixpoint (recipe transport only):** `--until-empty` / MCP `until_empty` on `apply` + `--max-passes` / `max_passes` (default 10) run `runApplyUntilEmpty` — dry-run probe → apply → targeted reindex of touched files → repeat until zero rows, conflicts, or cap; envelope adds `passes` and `terminated_by` ∈ `{empty, cap, conflicts, complete}`. Requires a recipe id (CLI) or `recipe` (MCP) — not on `apply_rows` / `apply_diff_input`.

**Git commit after apply:** `--commit "<msg>"` / `commit_message` on recipe `apply` and `apply_diff_input` runs `git add -- <touched>` + `git commit` after a clean apply (stderr / tool `{error}` on git failure; apply still succeeded). Before writing, the engine hands the canonical files it resolved to write to a `beforeWrite` guard that refuses the run (naming the files) when any has uncommitted staged or unstaged changes, so user lines are never swept in; paths are mapped through `git rev-parse --show-prefix` and fed to git via `--pathspec-from-file=- --pathspec-file-nul` under the scrubbed git environment. With `--until-empty` / `until_empty`, files earlier passes of the same run wrote are excluded from that check; a later pass reaching a dirty file stops without committing and names the already-written files. Commit runs only when `terminated_by === "empty"` (not on `cap` / `conflicts`); fixpoint passes merge all touched paths into `files` before staging. A `git add` / commit failure reports the edits on disk and lists the files with git's message, exit code, or spawn error.

**diff-json preview:** each emitted hunk includes `ambiguity_count` (occurrences of `before_pattern` on the line that no row claimed); warnings when `> 0` — mirrors the apply engine's column-addressed behaviour. Rows sharing a line collapse into one hunk showing every edit.

**Bundled diff-shape recipes** (emit the row contract; inspect with `codemap query --recipe <id> --format diff-json`): `rename-preview` (includes namespaced JSX tags), `migrate-import-source` (`auto_fixable: true`); `stale-imports`, `migrate-deprecated`, `migrate-jsx-prop` (`auto_fixable: false` — writes need `--force` unless allowlisted). Hydration also gives `migrate-import-source` the column of the module name, which the index does not store,. `stale-imports` emits indexed positions (`line_start`, `line_end`, specifier columns); output hydration (`src/application/edit-rows.ts`) fills `before_pattern` / `after_pattern` from the current source file on disk, tied to the bundled recipe that ran rather than to a result column. It reads only paths present in `files`, through the containment helper; ad-hoc SQL (even with an `edit_kind` column) and every project recipe override (even one reusing the same internal columns) are untouched. Query, formatted, MCP and HTTP output drops a row whose file changed or vanished; apply hydrates every indexed row instead so stale rows reach phase 1 as file/content conflicts. The recipes declare identity columns carried in every row: `file_path`, `source`, `unused_names` for `stale-imports` (unused local names as a JSON array). Gates, `row_key`, `signal_id`, `evidence_hash` and the baselines of this recipe compare by those identity columns; gate and baseline hydration fills rows from disk before ids or baseline diffs are computed, and internal offsets / `edit_*` columns never enter a key or output row. `stale-imports` emits one row per changed line. A statement on one line gets one edit that removes every unused name, supports import attributes (`with { type: "json" }`, `assert { … }`), keeps a line-1 BOM, and empties the line only when an all-unused statement is alone on it. A statement over several lines is parsed again and cut line by line (`stale-import-rows.ts`); the rows are dropped when the result would not parse. Hydration also keeps the classic-JSX factory (per the file's tsconfig and pragmas) and the names that a `{@link}` uses (`link_only_names`). Multiple statements on a line, namespace/side-effect companions, and comments or code beside the statement are left out. Pair read `deprecated-symbols` with `migrate-deprecated`; `find-jsx-usages` with `migrate-jsx-prop`. Golden map: [`testing-coverage.md`](./testing-coverage.md).

**Homonym-safe rename:** optional `define_in=<definition file_path>` on `rename-preview` anchors `target_symbols` and binding-resolved call/JSX sites (distinct from `in_file`, which only filters output row paths). Bare `old`/`new` still unions every same-named symbol. CLI shorthand: `codemap rename <old> <new> [--define-in <file_path>] [--in-file <prefix>] [--kind <k>]` → `apply rename-preview` (thin alias — same recipe + policy gates; see `codemap rename --help`). Before any write or dry run, `src/application/rename-check.ts` refuses a bundled `rename-preview` run (error, exit 1; HTTP 400) when the new name is invalid, reserved or would change what a name in an edited file or barrel means, when the old name, file or kind is unknown, when the definition file has a parse error, and for symbols whose uses the index can't follow (class members, parameter properties, exported members of a TypeScript namespace, global declarations, `declare module` declarations of another module). `query --recipe rename-preview` only returns rows and does none of this, and `apply --rows` / `--diff-input` write exactly the rows they get. `src/application/rename-modules.ts` keeps the parsing small: it reads only files that load a module from which the definition can be reached, plus own specifiers that do not resolve, mocks and `declare module` blocks, and searches the text before it parses. The checks run synchronously inside the request; in webpack's repository (108,000 files) a rename blocks for about 0.8 seconds. With `define_line` it anchors one definition of that file; `apply` refuses `define_in` alone when the file has several.

**Policy** (`src/application/apply-policy.ts`, recipe mode only): non-`auto_fixable` recipes reject writes unless `--force` / MCP `force: true`. `apply.autoApplyRecipes` in user config is an allowlist of recipe ids that may run without TTY `--yes` on non-interactive CLI (MCP/HTTP still require `yes: true` for writes). `--rows` / `apply_rows` / `--diff-input` bypass both gates — separate trust boundary for agent-supplied hunks.

**Discover → preview → apply** (agent loop): `query_recipe` / `query --recipe <id> --format diff-json` (or audit baseline `added` rows) → `apply` with `dry_run: true` → `apply` with `yes: true` (+ `force: true` when required). `actions[].command` of a `--json` answer is a shell line (`renderRecipeActionCommands`): `{{param}}` is filled, `{{row.name}}` stays for the caller to fill from the row.

**Non-goals on the apply path** (Moat A preserved): no curated write verbs with new semantics (`codemap fix deprecated`, …); **`codemap rename`** is a thin alias to `apply rename-preview` (same recipe + policy gates as outcome aliases → `query --recipe`). No severity / verdict engine on rows; no JS execution at apply time; no Path A AST apply engine; no cross-file transactional rollback.

**Rejected apply-path alternatives** (grep `rg "Path A|trust tiers|auto_fixable"` in `docs/` for related plans):

| Item                                                                                                                                                                     | Why rejected                                                                                    | Revisit when                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Curated write verbs (`codemap fix deprecated`, …) — excludes thin `codemap rename` → `apply rename-preview` ([#166](https://github.com/stainless-code/codemap/pull/166)) | Premature before recipe layer proves out; pro-verb sources disagreed on cap (8–12 vs 3–5)       | ≥3 diff-shape recipes ship AND agent-host UX needs verb discovery beyond `actions[].command`                                                                                                       |
| Parallel `applyAstPayload()` AST engine (Path A)                                                                                                                         | Competes with `ts-morph` / `jscodeshift`; printer burden; positioning blur; floor disappearance | ≥2 of: (a) ≥3 external teams hit substring wall; (b) concrete AST-shape demand; (c) ecosystem moves to AST patches AND substring is bottleneck; (d) Path B (`codemap-to-tsmorph`) handoff friction |
| Trust tiers (`safe` / `review` / `risky`)                                                                                                                                | Taxonomy debt; `auto_fixable` + `apply.autoApplyRecipes` cover same cases                       | Allowlist insufficient AND ≥2 consumers ship `jq`-style trust filters in CI                                                                                                                        |
| Per-row confidence scores in `diff-json`                                                                                                                                 | No consensus on computation                                                                     | Recipe needs per-site ranking when `before_pattern` matches multiple sites                                                                                                                         |
| Verifier as product surface (typecheck / lint / tests)                                                                                                                   | Scope creep; watch + reindex covers structural verify                                           | Consumer plan PR with concrete verifier shape                                                                                                                                                      |
| Reliability loop (conflict-rate / apply-success metrics)                                                                                                                 | No telemetry upload ([Floors](./roadmap.md#floors-v1-product-shape))                            | Consumer requests offline / self-hosted observability                                                                                                                                              |
| Generalised `references` + `bindings` consolidation before demand                                                                                                        | Incremental position tables first                                                               | Third position-table lands AND a recipe wants UNION across all three                                                                                                                               |
| `--branch` / `--output-patch` workflow flags                                                                                                                             | `--commit` is priority                                                                          | `--commit` insufficient in practice                                                                                                                                                                |
| Multi-line + kind-tagged row contract                                                                                                                                    | Single-line cases first                                                                         | Recipe needs multi-line AND workarounds fail                                                                                                                                                       |
| Cross-file moves (`move_to`)                                                                                                                                             | Higher risk than single-file                                                                    | Delete-source + insert-dest two-step insufficient                                                                                                                                                  |
| Cross-file atomic apply (backup + restore)                                                                                                                               | Per-file atomicity fine for ≤10 files                                                           | Real apply crosses 50 files AND phase-2 failure leaks partial state                                                                                                                                |

**Backlog (not rejected):** `organize-imports` diff-shape recipe; `codemap-to-tsmorph` Path B adapter — tracked in [roadmap.md § Backlog](./roadmap.md#backlog). **Tracked elsewhere:** C.9 entry-point integration — [`plans/c9-plugin-layer.md`](./plans/c9-plugin-layer.md).

**Show / snippet wiring:** **`src/cli/show-snippet-args.ts`** (shared argv parser) + **`src/cli/show-snippet-render.ts`** (shared terminal/JSON error helpers) + **`src/cli/cmd-show.ts`** + **`src/cli/cmd-snippet.ts`** — sibling CLI verbs sharing the same parser shape (`<name>` or **`--query '<field:value …>'`** + **`--with-fts`** + `--kind` + `--in <path>` + `--json`; show adds **`--print-sql`**) and the pure engines **`src/application/show-engine.ts`** (exact lookup + envelope builders), **`src/application/search-query-parser.ts`** + **`src/application/search-engine.ts`** (field-qualified search → parameterized SQL on `symbols`, optional `source_fts` join), and **`src/application/show-search-mode.ts`** (shared parse/normalize + FTS resolution + tiered routing via **`resolveExactNameFromParsedQuery`** + **`executeShowLookup`** + **`formatShowSearchSqlForQuery`** for CLI/MCP/HTTP). **Fast tier:** positional `<name>` or lone `name:Token` without a `%` wildcard (no `kind`/`path`/`in`/free text) → `findSymbolsByName` (`name = ?`, **`idx_symbols_name_covering`**). **Slow tier:** `name LIKE` (`%` is the wildcard; without one it matches anywhere in the name), multi-field query, or FTS free-text → `searchSymbols`. Exact lookup with filters: `findSymbolsByName({db, name, kind?, inPath?})`. Snippet FS read: `readSymbolSource({match, projectRoot, indexedContentHash?})` + `getIndexedContentHash(db, filePath)`. **`buildShowResult`** + **`buildSnippetResult`** envelope builders — same engines the MCP show/snippet tools call. Both verbs return the same `{matches, disambiguation?, warning?}` envelope — single match → `{matches: [{...}]}`; multi-match adds `{n, by_kind, files, hint}`; optional **`warning`** when FTS was requested but `source_fts` is empty. Snippet matches add `source` / `stale` / `missing` fields (additive — no shape divergence). **`--in <path>`** and **`path:`** inside **`--query`** normalize through `toProjectRelative(projectRoot, p)` (from **`src/application/validate-engine.ts`**). Stale-file behavior on `snippet`: `hashContent` (from **`src/hash.ts`**) compares on-disk content against `files.content_hash`; mismatch sets `stale: true` but source IS still returned. MCP tools `show` and `snippet` register parallel to the CLI surface (see [§ MCP wiring](#cli-usage)).

**Evidence columns (high-judgment recipes):** Some bundled recipes add optional **`reason`** and **`evidence_json`** TEXT columns on each result row — factual detection path for agents, not pass/fail verdicts. Contract: [golden-queries.md § Evidence columns](./golden-queries.md#evidence-columns-high-judgment-recipes).

**Coverage columns (CRAP recipes):** `high-crap-score` adds **`coverage_source`** and **`effective_coverage_pct`** — measured vs graph-estimated undertest signal. Contract: [golden-queries.md § Coverage columns](./golden-queries.md#coverage-columns-crap--enrichment-recipes).

**Confidence columns (deletion recipes):** `untested-and-dead` adds **`confidence`** (`high` \| `medium` \| `low`) on static dead exports — ingested zero coverage, unmeasured coverage, framework entry file. Contract: [golden-queries.md § Confidence columns](./golden-queries.md#confidence-columns-deletion-confidence-recipes).

**Recipes wiring:** **`src/application/recipes-loader.ts`** (pure transport-agnostic loader) + **`src/application/query-recipes.ts`** (cache + public API — `getQueryRecipeSql` / `getQueryRecipeActions` / `getQueryRecipeParams` / `listQueryRecipeIds` / `listQueryRecipeCatalog` / `getQueryRecipeCatalogEntry`, shared by CLI + MCP). Recipes live as file pairs: **`<id>.sql`** + optional **`<id>.md`**. The loader reads `templates/recipes/` (bundled, ships in npm package next to `templates/agents/`) and `<state-dir>/recipes/` (project-local — default `.codemap/recipes/`; honors `--state-dir` / `CODEMAP_STATE_DIR`; root-only resolution per the registry plan, no walk-up). Project recipes win on id collision; entries that override a bundled id carry **`shadows: true`** in the catalog so agents reading `codemap://recipes` at session start see when a recipe behaves differently from the documented bundled version. **`actions`** and recipe **`params`** declarations live in YAML frontmatter on each `<id>.md` — uniform shape across bundled + project. Param types are `string | number | boolean`; CLI passes values via repeatable `--params key=value[,key=value]`, MCP / HTTP pass nested `params: {key: value}` to `query_recipe`. Validation runs before SQL binding; missing / unknown / malformed params return the same `{error}` envelope as query failures. Hand-rolled YAML parser is scoped to block-list `actions:`, `params:`, and `identity:` (no `js-yaml` dep). Load-time validation rejects empty SQL and DML / DDL keywords (`INSERT` / `UPDATE` / `DELETE` / `DROP` / `CREATE` / `ALTER` / `ATTACH` / `DETACH` / `REPLACE` / `TRUNCATE` / `VACUUM` / `PRAGMA`) with recipe-aware error messages — defence in depth alongside the runtime `PRAGMA query_only=1` backstop in `query-engine.ts` (PR #35). `<state-dir>/index.db` is gitignored; `<state-dir>/recipes/` is NOT (verified via `git check-ignore`) — recipes are git-tracked source code authored for human review.

**Recipe anchors / `--print-plan`:** every recipe carries an anchor — `symbol`, `file`, or `global` — declared as top-level `anchor:` frontmatter in `<id>.md` and falling back to params (`name`/`symbol`/`callee`-style → symbol; `file`/`file_path`/`path`/`in_file`/`changed_files` → file; else global). Optional planner hints — `plan_scope:` (`neighbours` default, `importers`, `calls`, `ancestors`, `descendants`), `plan_depth_param:` (the recipe param that caps the walk), and `plan_prefix:` (a file param the SQL uses as `LIKE value || '%'`) — record how far past the anchor the SQL walks, so the plan covers the run instead of a one-hop subset (the `affected` query → `importers` + `max_depth`; `type-ancestors`/`type-descendants` → `ancestors`/`descendants` + `max_depth`; `stale-imports` → `plan_prefix: in_file`). `recipes-loader.ts` parses and validates them (unknown scope, scope on the wrong anchor, a depth cap without a multi-hop scope, a `plan_prefix` on a non-`file` anchor, or an undeclared depth/prefix param fails the load), and `query-recipes.ts` exposes the anchor and any declared hints on every catalog entry (`codemap recipes`, `codemap://recipes`). **`src/application/query-planner.ts`** (`buildQueryPlan`) never indexes or writes: symbol anchors read `symbols` plus the name-keyed tables the SQL reads, plus the recipe's walk, or whole-word text-scan the configured include set and resolve imports on disk when no index exists; file anchors read `dependencies` (one hop both ways, or the reverse closure for `plan_scope: importers`), expand a `plan_prefix` value over the indexed or included file list, or resolve imports/importers via `oxc-resolver`; global anchors return `mode: "full"`. A graph walk without a usable index returns `full` with a `transitive-needs-index` reason, and every unusable anchor value is reported with its own note (outside root, symlink out or inside — links are skipped — missing, directory, dead prefix). Index probes distinguish absent, planner-table-less, and unopenable databases. **`src/cli/cmd-query-plan.ts`** renders it — text with the recipe/params/notes/index state, or exactly `{anchor, mode, files}` under `--json`.

**Row identity.** `codemap query --json --with-row-keys` adds a `row_key` string to each flat result row. A recipe can specify its identity in the companion Markdown frontmatter using an `identity:` block list of result column names (`stale-imports`: `file_path`, `source`, `unused_names`). Without a declaration, Codemap sorts the column names and skips line and column positions. Audit attribution uses the same projection code with its existing required columns.

#### Decision surface: signal ids and evidence hashes

Spec: [#324](https://github.com/stainless-code/codemap/issues/324). Engine: **`src/application/decision-surface.ts`** (pure builders + the atomic writer + one read-only query seam). CLI wiring: **`src/cli/cmd-query.ts`** (`--surface <file>`). Consumers: `codemap verify` ([#338](https://github.com/stainless-code/codemap/issues/338)) and the MCP/HTTP **`decision_surface`** tool ([#339](https://github.com/stainless-code/codemap/issues/339)) — one shared build (`buildDecisionSurfaceForQuery`), so the inline document is deep-equal to what the CLI writes; the tool takes no path and writes no file (parent spec #324: over MCP/HTTP the surface is a response, not a file).

`codemap query --surface <file>` writes what an agent can cite and what `verify` re-checks. The artifact is explicit (a file the caller names), never hidden state — stdout stays byte-identical to a run without the flag.

```json
{
  "version": 1,
  "recipe": { "id": "find-references", "sql": "SELECT …", "identity": null },
  "params": { "name": "usePermissions" },
  "param_order": ["name"],
  "index": { "commit": "…", "last_indexed_commit": "…", "schema_version": 41, "fingerprint": "…" },
  "row_count": 1,
  "rows": [
    {
      "signal_id": "sig_…",
      "evidence_hash": "…",
      "row_key": "{"file_path":"…","kind":"function","name":"…"}",
      "row": { "file_path": "…", "name": "…", "line_start": 12, "…": "…" },
      "files": [{ "path": "…", "content_hash": "…" }]
    }
  ]
}
```

**Identity reuse.** `signal_id` builds on the existing stable row identity (`application/row-identity.ts` — the same `queryRowKey` projection `--with-row-keys`, `gate`, and audit attribution use), never a second scheme. `row_key` is the projection serialised; the recipe's declared `identity:` columns win, otherwise the sorted non-position columns are used. Because positions never enter the projection, line shifts cannot change the id — the acceptance property for citations. The id itself is `sig_` + the first 32 hex chars of `sha256(stableStringify({v, recipe, params, row_key}))`, where `recipe` is the recipe id, or `sql:<sha256(trimmed SQL)>` for ad-hoc SQL (no id exists to hang the identity on). Recipe ids deliberately ignore SQL text: editing a recipe's SQL keeps existing citations pointing at the same "this recipe, these params, this row" finding.

**Param normalisation.** `params` is the recipe's resolved bind values mapped back to names (`recipeParamValuesFromResolved`), with names sorted and values rendered as canonical strings (`true` / `false` for booleans, decimal for numbers). Optional params that resolved to `null` are omitted; defaults are included. `param_order` records every declared param name in the order the SQL's `?` placeholders bound at write time (declaration order — the order `resolveRecipeParams` iterates), for every run including zero/one-param ones. Sorting `params` for hashing loses positions, so the order travels separately; `verify` replays it even if the recipe's declaration is later reordered. Hash inputs go through `stableStringify` (recursive key sort, array order preserved, no insignificant whitespace), which is what makes the artifact reproducible across runs and runtimes.

**Cited columns.** Deterministic rule, not per-recipe opt-in: every result column **except** line / column positions (`line_start`, `line_end`, `name_column_start`, …), volatile columns (`*_at`, `indexed_at`, `last_modified`, `mtime`, `run_count`), the anchor columns (`signal_id`, `evidence_hash`, `row_key` — an anchor is never evidence, and `evidence_hash` cannot be an input to itself), and integer `id` / `*_id` surrogates (a rebuild may renumber them). Column names are sorted, so SQL column order never matters. `evidence_hash` = `sha256(stableStringify({v, row: citedColumns, files}))`, where `files` pairs every path-shaped column (`file_path`, `path`, `*_file_path`, `*_path`) with the snapshot's `files.content_hash` (`null` when the path is not indexed). Excluding positions keeps `signal_id` stable across a move, but a move rewrites the file, and a different `content_hash` changes `evidence_hash` — same as editing cited content (the row's own columns or any referenced file), which is exactly the `valid` → `stale` transition `verify` reports. Excluding the anchors is what lets `apply` recompute a row's evidence from the row it was handed, without re-running the recipe ([§ Apply — input modes, transport, and policy](#apply--input-modes-transport-and-policy)).

**Index revision.** `commit` is `git rev-parse HEAD` at generation (empty when git is unavailable), plus `meta.last_indexed_commit`, `SCHEMA_VERSION`, and `meta.index_fingerprint`. There is deliberately no timestamp and no file count: a surface written inside the project can itself be indexed (a `.json` in a non-git tree), and a revision that counted files would change on the next run — the artifact would invalidate itself. With these four values, re-running on an unchanged index rewrites byte-identical bytes.

**Write path.** `buildDecisionSurfaceForQuery` reads rows, file hashes, and meta from one read-only transaction (`withQueryRows`), so hashes anchor exactly the rows they describe; `--changed-since` filtering is applied to the rows first, matching stdout. Those rows come back to `runQueryCmd` and are what it prints, so the statement runs **once** — neither a refresh between two executions nor a non-deterministic statement can make the artifact and stdout disagree. `writeDecisionSurfaceForQuery` wraps the shared build with the file write: a sibling temp path then renamed (POSIX-atomic; temp removed on failure), and missing parent directories are created. A failed query or a failed write exits 1 without printing rows behind no artifact. The MCP/HTTP `decision_surface` tool calls the same build and returns the document inline.

**Refusals.** `--surface` needs a row-producing run: it composes with `--recipe` / `--params`, ad-hoc SQL, `--changed-since`, `--with-row-keys`, and every output format, and refuses `--ephemeral` (promises to write nothing), `--summary` / `--group-by` (reshaped rows), the baseline verbs (different artifact), and `--print-plan` / `--print-sql` (no query runs). Enforced at parse time and in `runQueryCmd`, like the other run-only flag refusals.

**Verify path.** `codemap verify --surface <file> (--cite <signal_id> | --doc <path>)…` ([#338](https://github.com/stainless-code/codemap/issues/338)) re-runs the surface's own statement with its recorded params through the same read-only `withQueryRows` seam and hashes the result with the same `buildDecisionSurface`, so the artifact and its verification cannot drift apart. **`src/application/verify-engine.ts`** is pure apart from that one read: `parseCitationTokens` scans `--doc` text for id-like `sig_` tokens (no special Markdown syntax — `` `sig_…` `` and `[codemap:sig_…]` both scan), `collectCitations` dedupes ids across `--cite` / `--doc` inputs, `classifyCitations` maps each id to `valid` (present, `evidence_hash` unchanged), `stale` (present, evidence changed — an edit or a move) or `unknown` (`reason: "not-in-surface"` for an id the surface never had, `reason: "missing"` for a row the re-run no longer returns, `reason: "malformed"` for a broken `sig_` token in scanned text that looks like an id but is not one), and `buildVerifyReport` adds counts + the `ok` flag. `resolveSurfaceBinds` binds the recorded params in the surface's recorded `param_order`, so a reordered declaration does not silently swap values; a surface without that order and 2+ declared params is refused, since its placeholder order is unknowable. Params that no longer bind (unknown name, missing required, params recorded for ad-hoc SQL) and a surface written for another `SCHEMA_VERSION` are likewise config errors, never verdicts. Exit codes: `0` every citation valid, `1` any `stale` / `unknown` (the CI gate), `2` usage/config error (bad flags, unreadable surface, params or schema mismatch, re-run failure). Freshness matches `query` — verify refreshes the index first unless `--no-auto-index`. Ad-hoc SQL surfaces key `signal_id` on the statement text, so a citation taken from a surface whose statement was later edited is `unknown` against the new surface by design. CLI wiring: **`src/cli/cmd-verify.ts`**. The MCP/HTTP **`verify`** tool ([#339](https://github.com/stainless-code/codemap/issues/339)) runs the same engine (`verifySurface` — `rerunSurfaceRows` → `classifyCitations` → `buildVerifyReport`) over an inline surface: `cite` ids plus `text` scanned for `sig_` tokens standing in for `--doc`, `stale` / `unknown` as a normal result (the report's `surface` field is `""` — no file exists over MCP/HTTP), and bad input returning a clear error naming the tool's inputs (`cite` / `text` — the CLI keeps `--cite` / `--doc`). Over HTTP, `verify` requests allow up to 16 MiB (every other tool caps at 1 MiB), so a surface built over HTTP can be verified over HTTP while the whole request body stays within that limit; the CLI `verify --surface <file>` has no such limit. Neither tool takes a path: the surface arrives inline and is replayed through the same read-only `withQueryRows` guards, so a hostile surface's `VACUUM INTO` / `ATTACH` / writing CTE is refused before any file opens. Both ride `withPreparedQuery` like `query_recipe` (auto-index + the whole-index guard), and both are `readOnlyHint: true`.

**Tool / resource handlers (transport-agnostic):** **`src/application/tool-handlers.ts`** + **`src/application/resource-handlers.ts`** — pure functions that take the args object an MCP tool / resource URI accepts and return a discriminated **`ToolResult`** (`{ok: true, format: 'json'|'sarif'|'annotations'|'mermaid'|'diff'|'diff-json'|'codeclimate'|'badge', payload}` — badge arm also carries `badgeStyle`; `{ok: false, error}`) or a **`ResourcePayload`** (`{mimeType, text}`). MCP and HTTP both wrap the same handlers — MCP translates to `{content: [{type: "text", text}]}`, HTTP translates to `(status, body)` with the right `Content-Type`. Engine layer untouched; transport changes don't ripple into the SQL.

**MCP wiring:** **`src/cli/cmd-mcp.ts`** (argv — `--watch` / `--no-watch` / `--debounce` + `--help`; bootstrap absorbs `--root`/`--config`) + **`src/application/mcp-server.ts`** (transport — tool / resource registry, SDK glue). Mirrors the `cmd-audit.ts ↔ audit-engine.ts` seam — CLI parses + lifecycle; engine owns the SDK. **`runMcpServer`** bootstraps codemap once at server boot (config + resolver + DB access become module-level state), instantiates `McpServer` from **`@modelcontextprotocol/sdk`**, attaches a **`StdioServerTransport`**, and resolves on client disconnect via **`src/application/session-lifecycle.ts`** (`createStdioDisconnectMonitor` — stdin EOF, stdout EPIPE, parent-PID poll — plus SDK `transport.onclose` and SIGINT/SIGTERM). With `--watch`, **`createManagedWatchSession`** holds one client for the stdio session and **`forceStop`** drains the watcher on exit. The transport connects before the first index run starts — see § Server indexing wiring. `instructions` carry the codebase map only when a complete index of the current schema exists at that moment. Tool handlers reuse the existing engine entry-points: **`query`** / **`query_recipe`** call **`executeQuery`** in **`src/application/query-engine.ts`** (same `[...rows]` / `{count}` / `{group_by, groups}` envelope `--json` would print) unless **`baseline`** is set — then **`compareQueryBaseline`** in **`src/application/query-baseline.ts`** (incompatible with non-`json` **`format`** / **`group_by`**); **`ingest_coverage`** calls **`runIngestCoverageOnDb`** in **`src/application/ingest-coverage-run.ts`** (CLI twin: `codemap ingest-coverage --json`); **`ingest_churn`** calls **`ingestChurnFromJsonFile`** in **`src/application/ingest-churn-run.ts`** (CLI twin: `codemap ingest-churn`). Both handlers pass `confineToRoot: true`, so a caller-supplied payload path must resolve inside the project root — `../outside.json`, an absolute path elsewhere, or a symlink out of the root is refused before any read (`resolveConfinedPayloadPath` in **`src/application/ingest-payload-path.ts`**, composing `src/path-containment.ts`); parse errors report the path, never the file's bytes. The CLI leaves `confineToRoot` unset — a local user can already read those files. **`query_batch`** loops per statement via **`handleQueryBatch`** → **`executeQuery`** (batch-wide defaults + per-item overrides; items are `string | {sql, summary?, changed_since?, group_by?}`); **`audit`** runs `resolveAuditBaselines` + `runAudit` from PR #33 unchanged; **`context`** / **`validate`** call `buildContextEnvelope` / `computeValidateRows` from **`src/application/context-engine.ts`** + **`src/application/validate-engine.ts`** (lifted out of `src/cli/cmd-*.ts` in PR #41 — see § Tool / resource handlers above). **`save_baseline`** is one polymorphic tool (`{name, sql? | recipe?}`) with a runtime exclusivity check — mirrors the CLI's single `--save-baseline=<name>` verb. **Tool naming**: snake_case throughout — Codemap convention matching the patterns in MCP spec examples and reference servers (GitHub MCP, Cursor built-ins); the spec itself doesn't mandate it. CLI stays kebab — translation lives at the MCP-arg layer. **Resources** split by freshness contract: `codemap://schema`, `codemap://skill`, `codemap://skill/<topic>`, `codemap://skill/full`, `codemap://rule`, and `codemap://mcp-instructions` use **lazy memoisation** — first `read_resource` populates a per-server-instance cache; constant for the server-process lifetime so eager-vs-lazy produce identical observable behavior. `codemap://recipes`, `codemap://recipes/{id}`, `codemap://files/{+path}`, and `codemap://symbols/{name}` are **live read-per-call** (no cache) so inline recency fields and index mutations under `--watch` don't freeze at first-read. `codemap://schema` queries `sqlite_schema` live (on first read, then cached); `codemap://skill` returns the rendered topic index (`assembleSkillIndex`), `codemap://skill/<topic>` returns one topic (`assembleSkillTopic`), `codemap://skill/full` returns the full document (`assembleAgentContent("skill")`), and `codemap://rule` / `codemap://mcp-instructions` call `assembleAgentContent("rule")` / `assembleMcpInstructions()` from `application/agent-content.ts`, which concatenates section files under `templates/agent-content/<kind>/`, reads each skill section's `topic` + `when` frontmatter, and dispatches `*.gen.md` files through `RENDERERS` (live recipe catalog, live `createTables()` DDL) — one MCP resource is registered per skill topic from `listSkillTopics()` so adding a section file adds its resource. See [agents.md § Section assembler](./agents.md#section-assembler-and-genmd). Output shape: each tool returns the JSON payload its CLI counterpart would print (`query batch`, `trace`, `explore`, `node`, `file`, `schema`, `context --include-snippets`, `ingest-coverage`); MCP wraps via `content: [{type: "text", text: JSON.stringify(payload)}]`. **`tools/list` ToolAnnotations** — advisory `readOnlyHint` / `destructiveHint` / `idempotentHint` per tool from **`src/application/mcp-tool-annotations.ts`** (central map beside **`mcp-tool-allowlist.ts`**); read paths (`query`, `show`, `audit`, …) → `readOnlyHint: true`; disk-write apply tools → `destructiveHint: true` (writes still require `yes: true`); index user-data mutators (`save_baseline`, `drop_baseline`, `ingest_coverage`) → `readOnlyHint: false` without `destructiveHint`. Omitted when an older `@modelcontextprotocol/sdk` lacks annotation fields (M.6 guard). `--changed-since` git lookups are memoised per `(root, ref)` pair across batch items so a `query_batch` of N items sharing the same ref does one git invocation, not N. Per-statement errors in `query_batch` are isolated — failed statements return `{error}` in their slot while siblings still execute.

**HTTP wiring:** **`src/cli/cmd-serve.ts`** (argv — `--host` / `--port` / `--token`; bootstrap absorbs `--root`/`--config`) + **`src/application/http-server.ts`** (transport — bare `node:http`; routes `POST /tool/{name}` to `tool-handlers`, `GET /resources/{encoded-uri}` to `resource-handlers`, plus `GET /health` / `GET /tools` / `GET /resources`). Default bind **`127.0.0.1:7878`** (loopback only — refuse `0.0.0.0` unless explicitly opted in via `--host 0.0.0.0`; any **`127.0.0.0/8`** address counts as loopback for the token rule). **`--token <secret>`** is optional on loopback; **mandatory** when binding a non-loopback address. When set, requires `Authorization: Bearer <secret>` on every request; `GET /health` is auth-exempt so liveness probes work without leaking the token. **CSRF + DNS-rebinding guard** (`csrfCheck`) runs before every route — rejects `Sec-Fetch-Site: cross-site` / `same-site` (modern-browser CSRF), any present `Origin` header (including the opaque string `null`; older-browser CSRF fallback), and `Host` header mismatch on loopback bind (DNS rebinding). Non-browser clients (curl, fetch from Node, MCP hosts, CI scripts) don't send those headers and pass through. The guard runs even on `/health` so a malicious local webpage can't probe for liveness. Output shape: HTTP returns each tool's native JSON payload directly (NOT MCP's `{content: [...]}` wrapper — HTTP doesn't need that transport artifact); `query` / `query_recipe` match `codemap query --json` row arrays (or `{count}` / `{group_by,groups}` when `summary` / `group_by` is set, or baseline diff when `baseline` is set — incompatible with non-`json` `format` / `group_by`; save/list/drop remain separate tools); other tools match their CLI `--json` envelopes; `format: "sarif"` payloads ship as `application/sarif+json`, `format: "annotations"` / `"mermaid"` / `"diff"` / `"badge"` (markdown) as `text/plain; charset=utf-8`, `format: "diff-json"` / `"codeclimate"` / `"badge"` + `badge_style: "json"` as `application/json; charset=utf-8`, JSON otherwise. Per-request DB lifecycle: open / `PRAGMA query_only = 1` / close per call (SQLite reader concurrency); 1 MiB request-body cap rejects trivial DoS. **`GET /tools`** returns the same advisory hint fields as MCP `tools/list` (`readOnlyHint` / `destructiveHint` / `idempotentHint` per entry via **`buildHttpToolCatalogEntry`**). SIGINT / SIGTERM → graceful drain via `server.close()`. Every response carries **`X-Codemap-Version: <semver>`** so consumers can pin / detect upgrades.

**Watch wiring:** **`src/cli/cmd-watch.ts`** (argv — `--debounce <ms>` / `--quiet`; bootstrap absorbs `--root`/`--config`) + **`src/application/watcher.ts`** (engine — pure debouncer + glob filter + injectable backend, see _Watch backends_ below). On every event the backend emits, the engine filters via `shouldIndexPath` (extensions that `include` can match, via `includeExtensionMatcher`, + project-local recipes; skips `node_modules` / `.git` / `dist`), debounces with a sliding window (default 250 ms), then calls `createReindexOnChange` which opens a DB, runs `runCodemapIndex({mode: 'files', files: [...changed]})`, closes the DB, and logs `reindex N file(s) in Mms` to stderr unless `--quiet`. SIGINT / SIGTERM drains pending edits via `flushNow()` before the watcher closes. **Default-ON for `mcp` / `serve` since 2026-05:** both transports embed the watcher via **`createManagedWatchSession`** in **`session-lifecycle.ts`** — MCP holds one client for the stdio session; HTTP does the same from the first request other than `/health`. Opt out with `--no-watch` or `CODEMAP_WATCH=0`. **`src/application/watch-policy.ts`** disables the watcher on WSL2 Windows drive mounts (`/mnt/*`) unless `CODEMAP_WATCH=1`. Standalone `codemap watch` runs the watcher decoupled from a transport for users wiring it next to a separate MCP / HTTP process. **Audit prelude optimization:** module-level `watchActive` flag; `handleAudit` skips its incremental-index prelude when active (and marks the close as readonly to avoid a wasted checkpoint). Explicit `no_index: false` still forces the prelude.

**Watch backends:** macOS and Windows use **`src/application/native-watch-backend.ts`**, one recursive `fs.watch` for the whole tree. Linux and other systems use [chokidar v5](https://github.com/paulmillr/chokidar). On macOS chokidar keeps one file open per watched file, and with more than 10,240 open files libuv can't start a process there, so every query failed with `spawn EBADF`. What the native backend adds to `fs.watch`:

- **Files still being written.** It reports a path once size and time have stayed the same for 200 ms, like chokidar's `awaitWriteFinish`.
- **Folders.** The system reports a moved or deleted folder without its files. The backend sends such a path as a `tree` event, and `createReindexOnChange` adds the indexed files at or below it. Files in a folder that appeared are found by reading it.
- **Lost events.** Windows reports a full buffer as an event without a name. macOS can drop events in a very large burst, and Node hides that. In both cases (for macOS: after more than 10,000 events) codemap checks the whole project with `refreshStaleIndex` once the burst is over, and says so once. A batch of more than 500 files is handled the same way.
- **Ignore rules** (all backends). A new file is indexed only if a full index would take it (`keepIncludedFiles`: `include` and Git); an indexed file needs no Git process. Only `include` patterns that name folders need a walk of the tree. A changed `.gitignore` checks the whole project. `info/exclude` and the `.gitignore` files above a project in a subfolder are outside the watched tree, so their times are polled.
- **Failure.** If a backend fails, `watchActive` stays off and codemap says once that it now works as with `--no-watch`.

Both backends skip excluded folders, `.git`, and the state folder except its recipes (`createWatchIgnore`).

#### Session lifecycle wiring

**Server indexing wiring:** **`src/application/server-indexing.ts`** — what `mcp` and `serve` do differently from a one-shot CLI run. Both call **`startServerIndexing`** at boot.

- **Child process.** SQLite work is synchronous, so a full rebuild in the server process would block every request for as long as it takes. `runCodemapIndexIfNeeded` therefore releases the index lock and calls **`refreshIndexInChild`**, which forks **`src/index-child.ts`** (own `tsdown` entry) with the server's resolved config, then takes the lock again and re-inspects the index. The refresh at boot and before `audit` runs there as a whole (`refreshStaleIndex`), because the freshness check and an incremental run are synchronous too. Only the incremental refresh before a query and the targeted runs of the watcher stay in the server process, and those that would turn into a full rebuild (`needsFullRebuild`, changed clone settings) go to the child, too. A thread in the child ends it within half a second after the server is gone, also after `kill -9` and while SQLite keeps the main thread busy. The `audit --base` / `gate --base` snapshot of another commit does too.
- **Waiting.** **`withinIndexWait`** wraps `readPreparedQuery` and the index check in `withCompleteIndex`. It waits for the first index run, then for the refresh, 20 s in total: MCP clients commonly stop waiting after 60 s. Handlers that wait more than once (`affected`, `audit`, `gate`) share one limit through **`withOneIndexWait`**. After that it throws **`IndexBuildingError`** with the progress `index.lock` records (`files.done` / `files.total`), which HTTP sends as **503** with `Retry-After`. A refresh that already runs goes on, but the abandoned call checks after it gets the lock and then starts no write and no read.
- **Automatic indexing off.** The watcher keeps a usable index up to date but never builds one (`serverMayNotBuild` in `watcher.ts`), so readers refuse and name `codemap --full`.
- **Lock.** Progress replaces `index.lock` as a whole. A lock that cannot be read is taken over after 5 s.
- **Shutdown.** **`stopServerIndexing`** kills the child, removes its lock and aborts lock waits. The previous index stays, because a rebuild is one transaction (§ One transaction). The process then exits without closing the file watcher, because chokidar closes its watchers one by one.

**`src/application/session-lifecycle.ts`** — transport-specific start/stop rules for long-running `mcp` / `serve` processes (one-shot CLI unchanged). **`createStdioDisconnectMonitor`** (MCP only) exits the process when the agent host is actually gone: stdin EOF, stdout `EPIPE`, boot parent PID no longer alive (2s poll), or SIGINT/SIGTERM. The MCP SDK's stdio `transport.onclose` alone is insufficient — it fires only after an explicit `transport.close()`, not when the parent crashes without tearing down the pipe. **`createManagedWatchSession`** starts chokidar for the first client: MCP acquires one right after `connect`, HTTP on the first authenticated request other than **`GET /health`**. Both keep it until **`forceStop`** drains the watcher at shutdown. **No MCP idle timeout:** `codemap mcp` does **not** exit after N minutes without tool calls while the stdio pipe stays open. IDE hosts spawn MCP once per session and do not reliably respawn it mid-conversation — an idle shutdown would break long pauses (human think time, reading, multi-step plans) with no recovery path. Orphan cleanup is handled by **disconnect detection**, not inactivity timers. **The watcher stays open between HTTP requests, too:** on macOS chokidar holds one watcher per file, and closing 7,900 of them blocked the server for 40 s. Left open, they cost no measurable CPU and up to 165 MB of memory on that project. **`GET /health`** liveness probes do not start it. Future **`MCP shared daemon per project`** could revisit opt-in idle policies with explicit client reconnect; not planned for stdio MCP today.

**Performance wiring:** **`--performance`** sets **`RunIndexOptions.performance`**, and `runCodemapIndexBody` then creates one **`PhaseRecorder`** (`phase-recorder.ts`). `refreshIndexTables` and `indexFiles` tell it which phase starts (`phases?.enter("insert")`). One phase is active at any time and the rest is `other`, so the phases add up to **`run_ms`**. `total_ms` is the wall-clock of `indexFiles` alone, without `collect_ms`, `churn_ms` and `commit_ms`. **Memory:** SQLite blocks the main thread, so a thread of its own (`memory-sampler-worker.ts`) reads the resident memory of this process, its worker threads included, every 100 ms, and every 500 ms adds all its child processes with `ps`. Without a usable `ps` (Windows, BusyBox) it reads this process only. A phase starts with the last sample before it, so a short one has a value too. `parse-worker-core.ts` records **`parseMs`** of each file for the list of slowest files. Env var **`CODEMAP_PERFORMANCE_JSON=<path>`** saves the **`IndexPerformanceReport`** as JSON after the run. Until then the file holds `{"unfinished_phase": "<phase>"}`, which stays there when the run dies. Consumers: [`bun run measure`](./benchmark.md#full-index-of-six-repositories) and [`bun run check:perf-baseline`](./benchmark.md#perf-baseline-regression-guardrail). Without `--performance` there is no recorder, no thread and no file.

**Agent templates:** `codemap agents init` writes thin pointer files (~18-line SKILL + ~25-line rule) to consumer disk; content is served live from `templates/agent-content/<kind>/*.md` as a layered skill and a single rule. `codemap skill` / `codemap://skill` print the topic index; `codemap skill <topic>` / `codemap://skill/<topic>` print one topic; `codemap skill --full` / `codemap://skill/full` print the full skill; `codemap rule` / `codemap://rule` print the rule. Section files concatenate in lexical order; each skill section declares `topic` + `when` frontmatter, which drives the index and the per-topic MCP resources; `*.gen.md` sections dispatch to renderers in `application/agent-content.ts` so recipe catalog + schema DDL auto-register. Pointer-version stamp (`<!-- codemap-pointer-version: N -->`) + once-per-process stderr nag (`maybeWarnStalePointers`) flag stale consumer templates; cure is `codemap agents init --force`. Full matrix: [agents.md](./agents.md).

**Timings and methodology:** [benchmark.md](./benchmark.md). **Startup / Node vs Bun** (not the same as benchmark scenarios): [benchmark.md § CLI and runtime startup](./benchmark.md#cli-and-runtime-startup).

### Help, version, and invalid argv

**`--help`** / **`-h`**, **`version`** / **`--version`** / **`-V`** are handled in **`src/cli/bootstrap.ts`** / **`src/cli/main.ts`** before config or DB access. Unknown **`--…`** flags and stray tokens for the default index mode are rejected with an error (see **`validateIndexModeArgs`**) instead of falling through to indexing.

### `--files` (targeted reindex)

When specific file paths are passed via `--files`, the indexer skips git diff, git status, and the full filesystem glob scan. It reads the set of already-indexed paths from the database (for import resolution), then only processes the listed files. Files with non-standard extensions (e.g. custom `include` globs) are accepted and indexed as text; a warning is printed but they are not skipped. Files that no longer exist on disk are automatically removed from the index via `ON DELETE CASCADE`. `--files` and watcher targets are normalized once to the stored project-relative POSIX form (`./a.ts`, `sub/../a.ts` and `/path/to/project/a.ts` → `a.ts`; the command refuses paths outside the project; Windows backslashes become `/`; a backslash on POSIX stays a filename character). Incremental, targeted, watcher, and scoped inputs walk each normalized path component with `lstat`, cache link-free directories for the run, and skip any path containing a symbolic link (matching full discovery's `followSymbolicLinks: false`; full-glob paths are trusted without rechecking). A previously indexed path that becomes such a link loses its rows on the next pass, and paths through a replaced folder are filtered before `git check-ignore` so they do not force a full rebuild. `--files` on an index with no coverage marker and no rows (or an existing partial index) records partial coverage and drops the commit stamp like a scoped run; extending a partial index through `--files` or the watcher recounts the include set, and a full index stays full. `query --print-plan` rejects symlinked anchors with a note that links are skipped.

## Programmatic usage

The npm package exports **`createCodemap`**, **`Codemap`** (`query`, `gate`, `index`), **`runCodemapIndex`** (advanced), **`codemapUserConfigSchema`**, **`parseCodemapUserConfig`**, **`defineConfig`**, **`CodemapDatabase`** (type), adapter types (`LanguageAdapter`, `getAdapterForExtension`, …), and **`ParsedFile`** — see **`src/api.ts`** / **`src/index.ts`** and **`dist/index.d.mts`**. Typical flow:

1. **`await createCodemap({ root, configFile?, config?, ephemeral? })`** — loads `<state-dir>/config.{ts,js,json}`, calls **`initCodemap`** and **`configureResolver`**.
2. **`await cm.index({ mode, files?, quiet? })`** — same pipeline as the CLI (incremental / full / targeted).
3. **`cm.query(sql)`** — read-only SQL against `.codemap/index.db` (opens the DB per call).

With **`ephemeral: true`** the handle indexes and queries in an in-memory database and writes nothing (see [§ Ephemeral runs](#ephemeral-runs)); **`cm.queryAsync(sql)`** builds that in-memory index on first use, **`cm.databasePath`** reads `":memory:"`, **`cm.ephemeral`** reports the mode, and **`cm.close()`** discards it early (`cm.closeAsync()` waits for that close and reports a failure). The mode is chosen at **`createCodemap`** and never switches inside a process — an existing handle cannot be turned ephemeral (start a fresh process with `ephemeral: true`).

**Constraint:** One project root per process — a second `initCodemap` / `createCodemap` with a different `root` throws. Audit `--base` uses an explicit index context for archive runs. Re-init on the same root is allowed.

### User config

Optional **`<state-dir>/config.{ts,js,json}`** (default `.codemap/config.*`; default export: object or async factory). **`--config <path>`** overrides with an explicit file (absolute or relative to cwd). Example shape: [`codemap.config.example.json`](../codemap.config.example.json). **Self-healing (D11):** `<state-dir>/.gitignore` is reconciled to canonical on every codemap boot via **`ensureStateGitignore`** (`src/application/state-dir.ts`); JSON config is reconciled via **`ensureStateConfig`** (`src/application/state-config.ts` — prunes unknown keys with a warning, sorts alphabetically, write-only-on-drift). TS/JS configs are validate-only at load time. Bumping the canonical `STATE_GITIGNORE_BODY` constant or the Zod schema IS the migration — every consumer's project repairs itself on next boot. Single attachment point: **`src/cli/bootstrap-codemap.ts`** runs the reconcilers before `loadUserConfig`.

**Validation:** **`codemapUserConfigSchema`** ([Zod](https://zod.dev)) — strict object (unknown keys are rejected). **`defineConfig({ ... })`**, **`parseCodemapUserConfig`**, and **`resolveCodemapConfig`** (CLI and merged `createCodemap({ config })`) all go through the same schema; **`createCodemap`** and the CLI load path validate config files at load time. Invalid config throws **`TypeError`** with a short path/message list.

**Exports:** `codemapUserConfigSchema`, `parseCodemapUserConfig`, `defineConfig`, and **`CodemapUserConfig`** (inferred type) from the package entry — see **`src/config.ts`** / **`dist/index.d.mts`**.

**`synthesis.heuristicCalls`** (optional, default `false`) — when `true`, runs callback synthesis after each `resolveCalls` pass (`deleteHeuristicCalls` → `resolveCalls` → `synthesizeCallbackCalls`). Two passes insert `provenance = 'heuristic'` edges: JSX parent→child composition ([#164](https://github.com/stainless-code/codemap/pull/164)) and EventEmitter handler dispatch ([#318](https://github.com/stainless-code/codemap/issues/318)) joining `evented_calls` registrations to matching `.emit` sites. When `false`, every resolve pass deletes all `provenance = 'heuristic'` rows index-wide before resolving. Opt-in: query `calls` rows with `provenance = 'heuristic'`. **Deferred (separate design):** class `setState`→render callback heuristics. See [§ `calls`](#calls--function-scoped-call-edges-one-row-per-call-strict) for the matching rules and limits.

**`clones`** (optional, default `{ enabled: false, minTokens: 40, mode: "strict" }`) — opt-in token-level clone detection. `enabled: true` (or `--with-clones` at index time; the CLI flag wins until `clones` changes in the config, and logs a stderr line when it overrides `enabled: false`) tokenises every indexed TS/JS file, caches the streams in `clone_token_streams`, and fills `clone_groups` / `clone_instances` on every index pass. `minTokens` is the shortest repeated run stored in code tokens (`/` closes, `f:*` field markers and `hole` are matched but do not count), so the `clones` recipe can narrow the threshold but never widen it below the index's value. `mode` is recorded per group; `strict` (exact normalised tokens) is the only implemented mode — `renamed` and `loose` are #333. Off means zero cost: no tokenisation pass, no cache rows, no clone rows. See [§ `clone_groups` / `clone_instances`](#clone_groups--clone_instances--clone-detection-derived-strict).

**Gates.** Copyable consumer-owned policies are documented in the [write your own gates guide](../apps/docs/content/guides/gates.mdx). No default gates ship. The optional `gates` array defines CI thresholds over queries. `codemap gate` runs preflight checks that need no index first (empty gate list, a scoped gate without `--base`, bad arguments; `--list` never indexes), then prepares the index like `query` through `runPreparedGate` in `tool-handlers.ts`: automatic indexing refreshes a missing or stale index; `--no-auto-index` / `autoIndex: false` skips the write but runs the real refresh decision (`inspectIndex`, including disk drift from uncommitted edits) and reports a stale warning on stderr and in `index_freshness`; a missing index is refused by name (naming `autoIndex` when config is the reason). Gate evaluation runs under the same in-process queue slot and cross-process index lock as `query`; `introduced` gates snapshot the base outside the lock and read the head index under it after the snapshot is ready. A failed refresh exits/returns the error and never a verdict. MCP / HTTP use `withPreparedGate` and the API uses `runPreparedGate` with an optional `{ noAutoIndex: true }`; freshness is attached only when indexing ran or a stale warning exists (the API JSON envelope gains optional `index_freshness`; formatted strings stay plain). Ephemeral gates keep their in-memory build. The GitHub Action runs its own index step first and invokes `gate` normally. `codemap gate` resolves recipe IDs and params through the recipe registry and executes both recipe and inline SQL via the shared query engine. It compares each result count to the configured `max`, which defaults to zero. Scope defaults to `all`. Both scoped modes resolve the merge base with `HEAD`. `introduced` runs the same SQL and bindings against the shared audit snapshot cache and keeps the head rows that a key has beyond its count at the base. `changed` uses the query changed-file set and requires a matching path column. Only an exceeded `error` threshold makes a completed evaluation fail CI. Audit reports structural deltas independently of gate config. CLI, MCP, HTTP, and the API evaluate the loaded configuration through `handleGate`. MCP sends the gate envelope in the first content block and appends freshness metadata separately only when there is something to report. The shared formatter uses failed gates for SARIF and annotations, and orders failed gates before passed gates in markdown. Every gate row also carries `signal_id` and `evidence_hash`, computed with the decision-surface helpers (`computeSignalId`, `computeEvidenceHash`, `normaliseRecipeParams`, `queryRowKey`) from the hydrated (filled) row — the same values `codemap query --surface`, `decision_surface` and `verify` give for the same recipe or SQL, params, and row, so an id copied from gate output verifies against a surface for that query and the gate row can be piped into `apply --rows`. The recipe's `actions` are a key of the gate, not of its rows. `actions` and anchor columns are never evidence. Ids describe the current index on every scope, rows that share a row key keep their own evidence hash, and a recipe column named `signal_id` / `evidence_hash` is overwritten with the computed values. File hashes are read for only the files the rows cite, in chunked `IN` queries, never the whole table per row. Gate SARIF results carry both values in `partialFingerprints` with rule ids, levels, locations, and messages unchanged; annotations and markdown list each finding's `signal_id`.

## Schema

> **Schema-growth principle:** schema breadth is the substrate every recipe layers on. Slimming a column for theoretical perf / simplicity is a regression unless empirically unread. See [`roadmap.md § Non-goals (v1) → Moats`](./roadmap.md#moats-load-bearing) — Moat B is the canonical home for this discipline.

**Fingerprints:** incremental runs compare **`files.content_hash`** — SHA-256 hex of raw file bytes from [`src/hash.ts`](../src/hash.ts) (same on Node and Bun). Details in the **`files`** table below.

**Fresh database:** the default CLI **`codemap`** (incremental) calls **`createSchema()`** in **`runCodemapIndex`** before **`getChangedFiles()`**, so the **`meta`** table exists before **`getMeta(..., "last_indexed_commit")`** runs on an empty **`.codemap/index.db`**.

Live schema version: `SCHEMA_VERSION` in [`src/db.ts`](../src/db.ts) — see [Schema Versioning](#schema-versioning) for bump policy.

All base tables use `STRICT` mode; **`source_fts`** is an FTS5 virtual table (no `STRICT`). Tables marked with `WITHOUT ROWID` store data directly in the primary key B-tree. PRAGMAs and index design: [SQLite Performance Configuration](#sqlite-performance-configuration).

### `files` — Every indexed file (`STRICT`)

| Column           | Type    | Description                                                          |
| ---------------- | ------- | -------------------------------------------------------------------- |
| path             | TEXT PK | Relative path from project root                                      |
| content_hash     | TEXT    | SHA-256 hex — see **Fingerprints** at § Schema                       |
| size             | INTEGER | File size in bytes                                                   |
| line_count       | INTEGER | Total lines                                                          |
| language         | TEXT    | `ts`, `tsx`, `css`, `md`, etc.                                       |
| last_modified    | INTEGER | File mtime (epoch ms)                                                |
| indexed_at       | INTEGER | When this row was written                                            |
| is_barrel        | INTEGER | 1 when every export is a re-export and no local value symbols exist  |
| has_side_effects | INTEGER | 1 when module-level calls or assignments were detected at parse time |

### `symbols` — Functions, constants, classes, interfaces, types, enums (`STRICT`)

| Column               | Type       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                   | INTEGER PK | Auto-increment row id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| file_path            | TEXT FK    | References `files(path)` ON DELETE CASCADE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| name                 | TEXT       | Symbol name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| kind                 | TEXT       | `function`, `const`, `let`, `var`, `class`, `interface`, `type`, `enum`, `namespace`, `method`, `property`, `getter`, `setter` (last four are class members; a field that holds a function is a `method`). A variable that holds a function in a wrapper call such as `memo(…)` is a `function` (the list is in the [glossary](./glossary.md#calls-table)). `let` / `var` are distinct from `const` so callers can filter on mutability (e.g. `WHERE kind = 'const'` excludes mutable bindings; `WHERE kind IN ('let','var')` lists reassignable ones). |
| line_start           | INTEGER    | Start line (1-based)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| line_end             | INTEGER    | End line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| signature            | TEXT       | Reconstructed signature with generics and return types (e.g. `identity<T>(val): T`, `interface Repo<T> extends Iterable<T>`, `class Store<T> extends Base<T> implements IStore<T>`)                                                                                                                                                                                                                                                                                                                                                                     |
| is_exported          | INTEGER    | 1 if exported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| is_default_export    | INTEGER    | 1 if default export                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| members              | TEXT       | JSON array of enum members (NULL for non-enums). Each entry: `{"name":"…","value":"…"}` (value omitted for implicit-value enums)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| doc_comment          | TEXT       | Leading JSDoc comment text (cleaned: `*` prefixes stripped, trimmed). NULL when absent. Preserves `@deprecated`, `@param`, etc. tags                                                                                                                                                                                                                                                                                                                                                                                                                    |
| value                | TEXT       | Literal value for `const` declarations (strings, numbers, booleans, `null`). NULL for non-literal or non-const symbols. Handles `as const` and simple template literals                                                                                                                                                                                                                                                                                                                                                                                 |
| parent_name          | TEXT       | Nearest **named** enclosing scope (class, function, method, namespace, arrow-assigned-to-const). Walks past anonymous arrows / IIFEs / callbacks (e.g. `forEach(() => …)` inside `foo` → `parent_name='foo'`). NULL when no named owner exists — true module-scope OR inside a top-level anonymous IIFE. **For a strict "module-scope only" filter use `scope_local_id = 0`** (the canonical answer), not `parent_name IS NULL`                                                                                                                         |
| visibility           | TEXT       | JSDoc visibility tag derived from `doc_comment` at parse time: `public` / `private` / `internal` / `alpha` / `beta`. NULL when no tag present. Tag must start its own line (after the JSDoc `*` prefix); first match in document order wins. Powers the `visibility-tags` recipe and `WHERE visibility = ?` queries via the partial index `idx_symbols_visibility`                                                                                                                                                                                      |
| complexity           | REAL       | Cyclomatic complexity (McCabe; `1 + decision points`) for function-shaped symbols (top-level `function`, named arrow/const, class and object methods). NULL for non-functions. Decision points: `if`, `while`, `do…while`, `for`, `for…in`, `for…of`, `case X:` arms (not `default:`), short-circuit logical/nullish operators, ternary `?:`, and `catch` clauses. Powers `high-crap-score`                                                                                                                                                             |
| cognitive_complexity | INTEGER    | Cognitive complexity by Sonar's rules, per function (see [glossary](./glossary.md#symbolscognitive_complexity--cognitive-complexity)), for the same symbols as `complexity` (NULL otherwise). Same oxc walk as cyclomatic. Powers `high-cognitive-complexity`                                                                                                                                                                                                                                                                                           |
| name_line            | INTEGER    | Line of the symbol-name token; below `line_start` when a decorator or comment comes first                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| name_column_start    | INTEGER    | 0-based column of the symbol-name token on `name_line` (per [R.6])                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| name_column_end      | INTEGER    | One-past-last column of the symbol-name token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| scope_local_id       | INTEGER    | Enclosing scope where the symbol's NAME is declared (joins `scopes.local_id`). Default `0` (module). A function stored under a member name has its own scope here, because an object literal has none                                                                                                                                                                                                                                                                                                                                                   |
| body_line_count      | INTEGER    | `line_end - line_start + 1` for function-shaped symbols; NULL for non-functions and `kind = 'function'` rows without a body                                                                                                                                                                                                                                                                                                                                                                                                                             |
| param_count          | INTEGER    | Parameter count for function-shaped symbols; NULL otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| nesting_depth        | INTEGER    | Max `if` / loop / ternary / `catch` nesting inside the body (an `else if` chain is one level); NULL for non-functions                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| return_type          | TEXT       | Stringified return type for function-shaped symbols; NULL when unannotated or N/A                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| is_async             | INTEGER    | 1 for async function-shaped symbols (`function`, `method`, arrow-assigned `function` kind)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| is_generator         | INTEGER    | 1 for generator function-shaped symbols                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| body_hash            | TEXT       | SHA-256 hex of canonicalized function **body** AST (identifiers → `$id`, literals → kind only, absent returns → `Literal:nullish`). Populated for function-shaped symbols when `body_line_count >= 2`; NULL otherwise. Powers `duplicates` recipe. Partial index `idx_symbols_body_hash`                                                                                                                                                                                                                                                                |
| class_scope_id       | INTEGER    | For an interface, a class declaration and the members of both, also of a class expression: `scopes.local_id` of the body. Members are its methods, accessors, fields and constructor parameter properties, also abstract ones and the signatures of an interface; a method of an object inside a field is none. NULL for everything else                                                                                                                                                                                                                |
| type_name            | TEXT       | For a variable, parameter, field or getter: the one type name it is written with (`Store` for `Store`, `Store<T>`, `Store \| null` or `= new Store()`; `lib.Store` for `= new lib.Store()`). NULL for every other type. The name is as written, not resolved                                                                                                                                                                                                                                                                                            |

### `calls` — Function-scoped call edges, one row per call (`STRICT`)

| Column                 | Type       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                     | INTEGER PK | Auto-increment row id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| file_path              | TEXT FK    | References `files(path)` ON DELETE CASCADE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| caller_name            | TEXT       | Nearest enclosing function, method or class declaration with a name; calls inside unnamed functions belong to it. A function stored under a fixed member name has that name: `{ a() {} }`, `{ a: () => {} }`, `{ "a": … }`, a class field `a = () => {}`, `exports.a = function () {}`, `Foo.prototype.a = …`. A variable or class field that holds it in a wrapper call (`memo`, `forwardRef`, `observer`, `useCallback`, `useEvent`, `useStableCallback`, `debounce`, `throttle`) names it too. `{ [a]() {} }`, `module.exports = …` and a function passed to any other call have none. `<module>` when there is none                                       |
| caller_scope           | TEXT       | Dot-joined scope path (e.g. `UserService.run`). Anonymous scopes encode as `$anon_<localId>` to avoid sibling-callback collisions, functions stored under a member name as `$member_<localId>.name`, because two objects can each hold a `run`; `<localId>` is the `scope_local_id` of their symbol. Calls directly at module top level use `<module>`; calls in module-level callbacks, loops or catches keep their `$anon_<localId>` segments.                                                                                                                                                                                                              |
| callee_name            | TEXT       | Name of the called function, `obj.method` / `obj.foo.bar` for member chains (recursive flatten), `this.method` for self, `super.method` for the base class. `x!` and `(x)` count as `x`. A receiver that is a result is named by its last call only: `get().then`, `expect().toBe`, `b().c` for `a.b().c()`, `new Foo().run`, `new *().run` when the class is no plain name. Any other receiver is `*`: `list[0].push` is `*.push`                                                                                                                                                                                                                            |
| line_start             | INTEGER    | 1-based line of the callee identifier token (per [R.6])                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| column_start           | INTEGER    | 0-based byte column of the callee token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| column_end             | INTEGER    | One-past-last column                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| args_count             | INTEGER    | Argument count; NULL when a spread argument is present                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| is_method_call         | INTEGER    | 1 when callee is a member expression (`obj.method()`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| is_constructor_call    | INTEGER    | 1 for `new Foo()` (`NewExpression`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| is_optional_chain      | INTEGER    | 1 when the call uses optional chaining (`?.`) on the callee or call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| is_optional_member     | INTEGER    | 1 when the callee is an optional member access (`obj?.method()` or `obj?.method?.()`); 0 for an optional call on a plain member (`obj.method?.()`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| caller_symbol_id       | INTEGER    | The caller's row in `symbols`, always in the same file. NULL for a file's top level and for methods of an unnamed `export default class`, which have no row. Tells functions with one name in one file apart: `call-path` and `impact` step from definition to definition                                                                                                                                                                                                                                                                                                                                                                                     |
| this_class_scope_id    | INTEGER    | Calls through `this` or `super`: the `class_scope_id` of the class that `this` is an instance of. NULL when `this` can be anything else, as in a `function` inside a method, in a method of an object or with a declared `this` parameter                                                                                                                                                                                                                                                                                                                                                                                                                     |
| this_is_static         | INTEGER    | 1 when `this` is the class itself: static methods, static fields and static blocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| callee_symbol_id       | INTEGER FK | Resolved callee in `symbols` (NULL when unresolved / external global)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| callee_resolution_kind | TEXT       | `same-file`, `imported`, `re-exported`, `library` (imported or required from a package that is not the project's own, or a test framework's global in a test file), `global`, or `unresolved` — set by `resolveCalls` after bindings; NULL on member calls that lead to no indexed definition                                                                                                                                                                                                                                                                                                                                                                 |
| provenance             | TEXT       | `ast` for extracted calls, `NULL` for legacy AST rows, `heuristic` for callback synthesis, `creates` for a link that is no call and no guess either: it leads from a named function or class to a function that an object, class field or assignment in it stores under a member name, at the position of that name. `call-path` and the walk of `impact`, `explore` and `node` follow it; `find-call-sites`, `index-summary` and the dead-code recipes read `NULL`/`ast` only. Heuristic rows are opt-in: query `calls` rows with `provenance = 'heuristic'`. Heuristic rows are inserted after `resolveCalls` and stay unresolved (`callee_symbol_id` NULL) |

Every call is a row: if `foo` calls `bar` three times, there are three rows, each with its place. To count callers, use `COUNT(DISTINCT file_path || ' ' || caller_scope)`. Same-named methods in different classes get distinct `caller_scope` values.

**Call resolution:** `src/application/call-resolver.ts` runs after bindings on full rebuild and after incremental file updates. Incremental call resolution uses the union of the heritage and binding refresh scopes and, when a member, type or base class of a file changed, its importers and the files whose calls went through it (`call_sources`). Named import aliases bind through `import_specifiers`. A direct `namespace.member()` binds when its receiver is an unshadowed namespace import and the member resolves to an indexed export. Other member calls bind when the class or interface of the receiver is written in the code (`src/application/member-calls.ts`): `this` and `super`, a class (`Store.make()`), and a variable, parameter, field or getter with a `type_name`, also in a row (`this.users.cache.get()`). The call leads to the member of that type, or of the nearest one above it that has it. A call through an interface leads to the member of the interface, never to a class that implements it, and a type check in front (`instanceof`) is not taken into account. Without one certain type the call keeps NULL resolution and stays out of the queue: type aliases, type parameters, values that a function returns, and a receiver whose name is declared twice in one function, because blocks have no scope. The callee spelling is preserved. Unresolved sites are staged in `unresolved_calls`; `meta.unresolved_calls_residual` is the global queue `COUNT(*)`.

**Callback synthesis** (`synthesis.heuristicCalls`) inserts heuristic rows after resolution and leaves them unresolved (`callee_symbol_id` NULL). JSX edges file the parent's file/scope against the rendered child. EventEmitter edges join `evented_calls` rows whose method is `emit` to registrations (`on` / `addListener` / `once` / `prependListener`) with the same event name:

- **Event name** — equal after parse-time resolution of string literals (including substitution-free template literals) and `const` bindings with string-literal initializers **visible from the call site's lexical scope** (a parameter or a differently-initialised `const` of the same name shadows it). Dynamic names (`emit(name)`, ``emit(`x-${y}`)``), member-expression names, and imported event-name constants are not synthesized.
- **Receiver** — the same _binding_, not the same text. Same-file rows carry a scope-qualified `receiver_key`: a local resolves to its declaring scope, so `this.events` in two classes or a local `emitter` in two functions are different emitters, while nested closures over one declaration match. Across files both sites must import the same `imported_name` from the same resolved module and the receiver root must **be** that import (a shadowing parameter or local never matches), with the module exporting the binding at module level — `export const bus`, `export default bus`, and `export { local as bus }` all resolve to the underlying symbol. Aliases (`import { bus as events }`) match; member-path receivers (`this.bus`, `bus.client`) are same-file only.
- **Handler** — an identifier bound, in the registration's lexical scope, to a `function` / `const` / `let` / `var` declaration or an imported binding; a parameter, a class member name, or an unresolvable global is not synthesized (the row is not recorded). Constructor parameters bind only inside the constructor body, so a sibling method's `bus` stays the import even when the constructor has a parameter of that name. An identifier handler registered at module scope is kept — its edge targets the handler symbol. Inline functions are attributed to the registration site's enclosing caller (the nearest named owner, so one inside an unnamed callback attributes to that owner), so a module-scope inline handler is skipped, as is one that would be a self-loop (the registrar emits the same event).

Emitter edges are filed under the emitting file and count against the same `MAX_HEURISTIC_EDGES_PER_FILE` cap as JSX edges; the join is capped in SQL on both sides — registrations per `(event_name, file, receiver)` group, pairs per emit site — so a common event name (`error`, `change`) cannot materialize an unbounded pair set. A scoped re-run rebuilds **every** heuristic edge of each affected emitting file — including same-file registrations and matches against other registering files — so unrelated handlers keep their edges when one registration file is re-indexed, and the incremental result equals a full build for those files. A registration that is **removed** while its emitting file is not itself re-indexed leaves its edge behind until that emitting file's own resolve pass (`--full`, or an incremental index that reaches it through a surviving registration) clears it. Not synthesized: `removeAllListeners` / `off` deregistration, wildcard or regex event names, member-expression handlers (`emitter.on('x', this.handler)`), `trigger` / `dispatchEvent` spelling, and emitters reached through a call result (`getBus().on(…)`).

### `call_sources` — Files that decide where calls lead (`STRICT, WITHOUT ROWID`)

| Column      | Type | Description                                                                                                                                          |
| ----------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| source_path | TEXT | File that was read to resolve a member call: it declares a type, a field or a base class on the way, or it is the file an import on the way leads to |
| file_path   | TEXT | File with the call                                                                                                                                   |

PRIMARY KEY `(source_path, file_path)`. Files that `file_path` imports itself are left out, because an update follows imports anyway. An update resolves the calls of `file_path` again when `source_path`, or a file it re-exports, changes.

### `unresolved_calls` — Staging queue for unresolved call sites (`STRICT`)

| Column         | Type       | Description                                    |
| -------------- | ---------- | ---------------------------------------------- |
| id             | INTEGER PK | Auto-increment row id                          |
| file_path      | TEXT FK    | References `files(path)` ON DELETE CASCADE     |
| caller_scope   | TEXT       | Caller scope path at the call site             |
| callee_name    | TEXT       | Callee identifier as stored on the `calls` row |
| line_start     | INTEGER    | 1-based line of the call site                  |
| column_start   | INTEGER    | 0-based column of the callee token (nullable)  |
| reference_kind | TEXT       | Default `call`                                 |
| created_at     | TEXT       | ISO timestamp when the row was queued          |

Bundled recipe: `index-summary` (`calls_unresolved`).

### `type_members` — Properties and methods of interfaces and object-literal types (`STRICT`)

| Column      | Type       | Description                                               |
| ----------- | ---------- | --------------------------------------------------------- |
| id          | INTEGER PK | Auto-increment row id                                     |
| file_path   | TEXT FK    | References `files(path)` ON DELETE CASCADE                |
| symbol_name | TEXT       | Name of the parent interface or type alias                |
| name        | TEXT       | Property or method name                                   |
| type        | TEXT       | Type annotation string (e.g. `string`, `(key) => number`) |
| is_optional | INTEGER    | 1 if `?` modifier present                                 |
| is_readonly | INTEGER    | 1 if `readonly` modifier present                          |
| doc_comment | TEXT       | The member's doc comment                                  |
| line_start  | INTEGER    | Line the member starts on                                 |

### `type_heritage` — Class/interface extends and implements edges (`STRICT`)

| Column               | Type       | Description                                                                                                                         |
| -------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| id                   | INTEGER PK | Auto-increment row id                                                                                                               |
| child_file_path      | TEXT FK    | File defining the child type                                                                                                        |
| child_name           | TEXT       | Child class or interface name                                                                                                       |
| child_kind           | TEXT       | `class` or `interface`                                                                                                              |
| child_line_start     | INTEGER    | Child definition line                                                                                                               |
| child_scope_local_id | INTEGER    | `scopes.local_id` of the scope the child declaration sits in (`0` is module scope); the base lookup walks outward from it           |
| relation             | TEXT       | `extends` or `implements`                                                                                                           |
| base_simple_name     | TEXT       | Unqualified base name used for graph walks                                                                                          |
| base_qualified_name  | TEXT       | Qualified base when present (e.g. `pkg.Type`); `(expression)` marks non-simple extends/implements expressions excluded from resolve |
| base_file_path       | TEXT       | Resolved definition file, or the provider file a `qualified-unresolved` base's root still reaches (null until resolve pass)         |
| base_symbol_id       | INTEGER FK | Resolved `symbols.id` (null when unresolved)                                                                                        |
| resolution_kind      | TEXT       | `same-file`, `imported`, `qualified-unresolved`, or `unresolved`                                                                    |
| type_args            | TEXT       | Comma-separated generic args when present (display only; walks use `base_simple_name`)                                              |

Populated at parse time from oxc AST; `heritage-resolver` fills `base_file_path` / `base_symbol_id` after bindings on full rebuild. Imported bases follow re-exports with the same export graph as `re_export_chains`: explicit exports win over `export *`, stars exclude `default`, and a name that two stars take from different declarations stays unresolved. `import * as NS` and `export * as NS` bases (`NS.Base`) resolve through the module's exports. Incremental `--files` re-resolves rows in changed files plus importers of those files, directly or through barrels, and consumers pointing at changed base files. Powers `type-ancestors` and `type-descendants` recipes.

### `imports` — Import statements and static CommonJS `require()` (`STRICT`)

Static `import` declarations plus `require("<string>")` calls (`.cjs` / CommonJS files get the same graph) and `import x = require("<string>")`. A row that binds the whole module to a name (`const x = require(…)`, `import x = require(…)`) lists `* as x` in `specifiers`. One that takes names out of it (`const { a, b: c } = require(…)`) lists the local names, `a` and `c`. Non-literal `require(expr)` / template args are skipped — the target is not statically knowable. CSS `@import` sources land here too, from the CSS parser, and resolve by [CSS rules](#import-resolution--resolverts-oxc-resolver).

| Column        | Type       | Description                                                                                 |
| ------------- | ---------- | ------------------------------------------------------------------------------------------- |
| id            | INTEGER PK | Auto-increment row id                                                                       |
| file_path     | TEXT FK    | File containing the import                                                                  |
| source        | TEXT       | Import specifier (e.g. `~/utils/date`, `react`)                                             |
| kind          | TEXT       | `import` or `require`, selects package resolution                                           |
| resolved_path | TEXT       | Resolved absolute → relative path (via `oxc-resolver`)                                      |
| specifiers    | TEXT       | JSON array of imported names                                                                |
| is_type_only  | INTEGER    | 1 if `import type`                                                                          |
| line_number   | INTEGER    | 1-based line of the statement (CSS `@import`: the rule line)                                |
| line_end      | INTEGER    | 1-based line where a static `import` statement ends (NULL for `require()`, CSS, older rows) |

### `exports` — Export declarations (`STRICT`)

| Column                  | Type       | Description                                                                |
| ----------------------- | ---------- | -------------------------------------------------------------------------- |
| id                      | INTEGER PK | Auto-increment row id                                                      |
| file_path               | TEXT FK    | File containing the export                                                 |
| name                    | TEXT       | Exported name (`*` for `export * from`)                                    |
| kind                    | TEXT       | `value`, `type`, `re-export`                                               |
| is_default              | INTEGER    | 1 if default export                                                        |
| re_export_source        | TEXT       | Literal module specifier from the re-export                                |
| re_export_resolved_path | TEXT       | Indexed target path from the configured resolver, or NULL                  |
| re_export_imported_name | TEXT       | Source-side name for a named re-export or local export alias               |
| is_re_export            | INTEGER    | 1 when `kind = 're-export'`                                                |
| line_start              | INTEGER    | 1-based line of the export-name token (per [R.6])                          |
| line_end                | INTEGER    | 1-based last line of the export declaration                                |
| column_start            | INTEGER    | 0-based byte column of the name token                                      |
| column_end              | INTEGER    | One-past-last column                                                       |
| statement_line_start    | INTEGER    | 1-based line of the `export` keyword on a re-export; NULL on local exports |
| is_type_only            | INTEGER    | 1 for `export type …`, also from another module, and for exported types    |

### `components` — React components (detected by PascalCase + JSX return or hook usage) (`STRICT`)

| Column            | Type       | Description                   |
| ----------------- | ---------- | ----------------------------- |
| id                | INTEGER PK | Auto-increment row id         |
| file_path         | TEXT FK    | File containing the component |
| name              | TEXT       | Component name                |
| props_type        | TEXT       | Props type/interface name     |
| hooks_used        | TEXT       | JSON array of hooks called    |
| is_default_export | INTEGER    | 1 if default export           |

### `dependencies` — Resolved file-to-file dependency graph (`STRICT, WITHOUT ROWID`)

One row per distinct resolved edge. Sources: static `import` rows, `export … from` re-export sources (run through the same resolver as imports, so tsconfig aliases apply), and resolved literal dynamic `import()`. Self-edges and unresolved specifiers are excluded.

| Column    | Type    | Description                                                      |
| --------- | ------- | ---------------------------------------------------------------- |
| from_path | TEXT FK | Importing / re-exporting file (PK part 1)                        |
| to_path   | TEXT    | Imported / re-exported file (PK part 2)                          |
| kind      | TEXT    | `static` (import / re-export) or `dynamic` (resolved `import()`) |

Static edges are inserted before dynamic ones, so a pair that is both statically and dynamically imported keeps `kind = 'static'` (`INSERT OR IGNORE` on the composite PK). Every consumer — `affected`, `impact --via dependencies`, `fan-in` / `fan-out`, cycles, boundary rules — walks both kinds; filter with `WHERE kind = 'dynamic'` when provenance matters.

### `import_specifiers` — Per-specifier breakdown of `imports.specifiers` (`STRICT`)

| Column                 | Type       | Description                                                                                       |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------------------- |
| id                     | INTEGER PK | Auto-increment row id                                                                             |
| file_path              | TEXT FK    | File containing the import                                                                        |
| source                 | TEXT       | Module specifier                                                                                  |
| line                   | INTEGER    | Line number                                                                                       |
| column_start           | INTEGER    | 0-based column of the local binding token (module string for a bare import)                       |
| column_end             | INTEGER    | One-past-last column                                                                              |
| imported_name          | TEXT       | Original exported name (or `default` / `*`)                                                       |
| imported_line          | INTEGER    | 1-based line of the original named import token, NULL for other kinds                             |
| imported_column        | INTEGER    | 0-based column of the original named import token, NULL for other kinds                           |
| local_name             | TEXT       | Local binding name (different from `imported_name` for `import { foo as bar }`)                   |
| kind                   | TEXT       | `named` / `default` / `namespace` / `side-effect`                                                 |
| is_type_only           | INTEGER    | 1 if this specifier is `type`-only                                                                |
| specifier_column_start | INTEGER    | 0-based UTF-16 string offset (not bytes) where the specifier starts (including a `type` modifier) |
| specifier_column_end   | INTEGER    | 0-based UTF-16 string offset one past the specifier's local token                                 |
| import_id              | INTEGER FK | Parent `imports.id`; populated for all specifier rows including side-effect                       |

### `scopes` — Lexical scope graph (`STRICT, WITHOUT ROWID`)

Per [R.11]. One row per function / arrow / class / method / interface / type-alias / namespace / for / catch + module-root scope (`local_id = 0`).

| Column            | Type    | Description                                                                                                       |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| file_path         | TEXT FK | File containing the scope (PK part 1)                                                                             |
| local_id          | INTEGER | Per-file 0-based scope id (PK part 2). Module = 0; nested scopes increment                                        |
| kind              | TEXT    | `module` / `function` / `arrow` / `class` / `method` / `interface` / `type-alias` / `namespace` / `for` / `catch` |
| parent_local_id   | INTEGER | Enclosing scope's `local_id`, NULL for the module root                                                            |
| line_start        | INTEGER | Body start line                                                                                                   |
| line_end          | INTEGER | Body end line                                                                                                     |
| owner_symbol_name | TEXT    | Named owner (function, class, method, or namespace name), NULL for anonymous (callback arrows, catch, for)        |

### `references` — Every identifier USE (`STRICT`)

Per [R.11]. Column-precise per [R.6]. Native HTML JSX tags / attribute names / object-literal long-hand keys / non-computed member accesses, labels, `import.meta` / `new.target`, import attribute keys, tuple labels, class and abstract member names and declaration names are NOT emitted (they're not bindings); the table tracks identifier bindings only. `kind='member'` rows ARE emitted for non-computed property access (`<UI.Panel />` included) so consumers that want member-name positions can filter them in.

`kind` is the lookup space TypeScript resolves the identifier in, not the space of the declaration it lands on. The root of an `interface … extends` or a `class … implements` entity name is a `type` operand (`interface X extends API.Base`, `class C implements API.Contract`), so saved queries that filter those heritage references by `kind = 'value'` need `kind = 'type'` instead. A class `extends` root keeps `value` (`class Dog extends Mammal`), as does a `typeof` operand, including `typeof import("pkg").X`.

| Column                   | Type       | Description                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                       | INTEGER PK | Auto-increment row id                                                                                                                                                                                                                                                                                                           |
| file_path                | TEXT FK    | File containing the reference                                                                                                                                                                                                                                                                                                   |
| name                     | TEXT       | Identifier name                                                                                                                                                                                                                                                                                                                 |
| line_start               | INTEGER    | 1-based line                                                                                                                                                                                                                                                                                                                    |
| column_start             | INTEGER    | 0-based byte column                                                                                                                                                                                                                                                                                                             |
| column_end               | INTEGER    | One-past-last column                                                                                                                                                                                                                                                                                                            |
| kind                     | TEXT       | `value` / `type` / `jsx` / `member` — the lookup space, so the root of an `interface … extends` or `class … implements` name is `type`, while a class `extends` root and a `typeof` operand are `value`                                                                                                                         |
| scope_local_id           | INTEGER    | Enclosing scope (joins `scopes.local_id` in the same file)                                                                                                                                                                                                                                                                      |
| is_write                 | INTEGER    | 1 for assignment LHS / `++` / `--` / `delete` / destructuring target / declaration-with-init / for-of/in LHS. In `a.b.c = 1` only `c` is written. Compound assignment, `++`, `--` and `delete` also emit the read row                                                                                                           |
| is_shorthand             | INTEGER    | 1 when the token is both key and value (`{ size }`, `const { size } = o`), so a rename must keep the key                                                                                                                                                                                                                        |
| unindexed_scope_local_id | INTEGER    | Scope that declares this name without a `symbols` row (a parameter of a function type, the name of a function expression, an enum member, `infer X`), or the current scope for a name that belongs to another module (`import("m").X`, the `x` in `export { a as x }`). The binding stops there as `unresolved`. NULL otherwise |
| is_optional_member       | INTEGER    | 1 when this member occurrence is optional access (`obj?.fn`), recorded per occurrence — `rename-preview` uses it to prove `?.` at each `L?.fn` token                                                                                                                                                                            |
| is_qualifier             | INTEGER    | 1 for the left side of `Model.Item` in a type. Only there can a type reference bind to a namespace                                                                                                                                                                                                                              |

### `bindings` — Per-reference resolution to the originating symbol (`STRICT, WITHOUT ROWID`)

Per [R.12]. One row per non-`member`-kind `references` row. Resolved after files+symbols+imports settle. Incremental and targeted runs replace the bindings of changed files and of files that import a changed name, also through re-export barrels ([Incremental Updates](#incremental-updates)). For added and deleted files that means all importers. Two scope expansions, before and after the rows are replaced, share a reverse-edge cache that is refreshed for files whose module edges changed. This preserves consumers from both sides. The scoped resolver reads lexical rows for those consumers and loads export rows and target symbols as resolution reaches them. Cycles and re-export chains are recomputed when an import or export changed, and when files came or went. No-change runs retain the existing fast path.

| Column             | Type    | Description                                                                     |
| ------------------ | ------- | ------------------------------------------------------------------------------- |
| reference_id       | INTEGER | PK + FK → `references(id)` CASCADE                                              |
| resolved_symbol_id | INTEGER | FK → `symbols(id)` SET NULL. NULL for `is_external=1` / `global` / `unresolved` |
| resolution_kind    | TEXT    | `same-file` / `imported` / `re-exported` / `global` / `unresolved`              |
| is_external        | INTEGER | 1 when the import target isn't in the indexed set (e.g. `react`, `lodash`)      |

### `function_params` — Typed parameters per function/method (`STRICT`)

One row per leaf parameter binding, ordered by `position`. Pattern params (`function f({a, b})`) emit one row per leaf.

| Column       | Type       | Description                                                    |
| ------------ | ---------- | -------------------------------------------------------------- |
| id           | INTEGER PK | Auto-increment row id                                          |
| file_path    | TEXT FK    | File containing the owning function                            |
| owner_name   | TEXT       | Function / method / arrow / constructor / getter / setter name |
| owner_kind   | TEXT       | Disambiguates same-name function vs method in the same file    |
| position     | INTEGER    | 0-based index in the params array                              |
| name         | TEXT       | Leaf binding name                                              |
| type_text    | TEXT       | Type annotation as written (NULL for untyped params)           |
| default_text | TEXT       | Raw default-expression source (NULL when no default)           |
| is_rest      | INTEGER    | 1 for `...rest` params                                         |
| is_optional  | INTEGER    | 1 for `?` or AssignmentPattern (default-valued) params         |
| line_start   | INTEGER    | 1-based line of the binding                                    |
| column_start | INTEGER    | 0-based column of the binding token                            |
| column_end   | INTEGER    | One-past-last column                                           |

### `file_churn` — Git churn metrics per indexed file (`STRICT`)

One row per indexed file with git history in scope. Populated on **every index pass** by `refreshFileChurn` — git repos via `ingestFileChurnFromGit` (`git log --numstat --no-renames`; after the first pass only for the files that were written or that a commit in `<last HEAD>...HEAD` touched, and for all files again at the first new commit after a week, because the weights fade with time, or at every new commit with `churn.since`); when config **`churn.file`** is set, JSON ingest runs instead and **skips** git log. Tunable via `churn.halfLifeDays` (default 90) and optional `churn.since` / CLI `--churn-since <ref>`. Non-git repos skip automatic git ingest (table empty until seeded). `churn_trend` is `accelerating` \| `stable` \| `cooling` when enough history exists, else NULL.

Every row records its writer in `source`: `git` (git log), `config` (configured `churn.file`), or `manual` (a gap fill copied from [`file_churn_ingest`](#file_churn_ingest--ingested-churn-user-data-strict)). Every writer passes its source explicitly — no default, so a fixture or config ingest cannot record itself as `git`. One rule governs every refresh: **derived rows win per path, manual rows fill only gaps.** A derived refresh deletes only rows `WHERE source <> 'manual'`, inserts its own rows with `INSERT OR REPLACE` (so a path Git now tracks switches from the hand-ingested value to Git's), then `fillIngestedChurnGaps` (`src/db.ts`) copies preserved rows in with `INSERT OR IGNORE`, tagged `manual`, for indexed paths no derived writer covered. An untracked file in a Git repo therefore keeps the value the user ingested, and a pass whose `git log` failed keeps the existing derived rows instead of wiping them. A full refresh in a checkout that is no longer a Git repository at all (`probe.kind === "not-a-repository"`) is the exception: it deletes every derived row — `source = 'git'` **and** `source = 'config'` — because no later pass could ever reproduce them; an `idle`, deletion-only or scoped pass never does, since it never recomputed every row. `codemap ingest-churn` replaces the preserved set, deletes only `source = 'manual'` rows, and gap-fills, so re-ingested values reach recipes immediately and Git/config rows are never touched.

| Column           | Type    | Description                                                                |
| ---------------- | ------- | -------------------------------------------------------------------------- |
| file_path        | TEXT PK | FK → `files(path)` CASCADE                                                 |
| commit_count     | INTEGER | Distinct commits touching the file in scope                                |
| weighted_commits | REAL    | Recency-weighted commit count (default 90-day half-life exponential decay) |
| lines_added      | INTEGER | Sum of added lines from numstat                                            |
| lines_removed    | INTEGER | Sum of removed lines from numstat                                          |
| last_commit_at   | TEXT    | ISO timestamp of most recent commit touching the file                      |
| churn_trend      | TEXT    | `"accelerating"` \| `"stable"` \| `"cooling"` — nullable in v1             |
| computed_at      | TEXT    | ISO timestamp when ingest last ran                                         |
| source           | TEXT    | Writer provenance: `"git"` \| `"config"` \| `"manual"` (NOT NULL, CHECK)   |

Powers **`churn-complexity-hotspots`** recipe (`hotspot_score`, `hotspot_score_normalized`; file or symbol grain via `by_symbol`). Non-git / fixtures: **`codemap ingest-churn`**, MCP/HTTP **`ingest_churn`**, or config **`churn.file`**. Distinct from outcome alias **`hotspots`** → `fan-in`. MCP/HTTP **`ingest_churn`** passes `confineToRoot` into `ingestChurnFromJsonFile` — a payload path outside the project root (relative escape, absolute path, or symlink) is refused before the file is read; CLI and config `churn.file` keep local-trust reads. JSON parse failures report the path only, never the file's bytes.

### `file_metrics` — Per-file aggregate metrics (`STRICT`)

One row per indexed TS/JS file. Line classification is regex-light (blank if `/^\s*$/`; comment if line starts with `//`, `/*`, `*`, `*/`).

| Column          | Type    | Description                           |
| --------------- | ------- | ------------------------------------- |
| file_path       | TEXT PK | FK → `files(path)` CASCADE            |
| total_lines     | INTEGER | All lines, including blank + comment  |
| code_lines      | INTEGER | `total - blank - comment`             |
| blank_lines     | INTEGER | Whitespace-only lines                 |
| comment_lines   | INTEGER | Lines starting with `//` / `/*` / `*` |
| let_count       | INTEGER | `symbols.kind = 'let'` count          |
| const_count     | INTEGER | `symbols.kind = 'const'` count        |
| var_count       | INTEGER | `symbols.kind = 'var'` count          |
| function_count  | INTEGER | `symbols.kind = 'function'` count     |
| arrow_count     | INTEGER | Reserved (kind disambiguation TBD)    |
| class_count     | INTEGER | `symbols.kind = 'class'` count        |
| interface_count | INTEGER | `symbols.kind = 'interface'` count    |
| export_count    | INTEGER | `exports` row count for this file     |

### `re_export_chains` — Materialised re-export resolution (`STRICT, WITHOUT ROWID`)

One row per `(from_file, from_name)` re-export. Local and explicit exports take precedence over star exports, and stars exclude `default`. When star paths reach different terminal bindings for the same name, the row is omitted. Paths to the same binding produce one row with the shortest hop count. Name discovery and chain resolution stop at 10 hops. A star barrel with no indexed target retains a truncated `*` row. A default re-export uses the terminal local declaration or identifier name when available. Anonymous defaults use `to_name = 'default'`. Star routing retains a name → branches table per barrel only while it fits `STAR_ROUTE_CACHE_LIMITS` (branch references); past that ceiling the barrel keeps a file → targets index within the reach-entry budget (`STAR_ROUTE_CACHE_LIMITS.totalReachEntries`) and answers each lookup from the files that export the name, so overlapping barrels never retain the full name × target cross-product. When a pass spends the reach-entry budget too, the remaining barrels fall back to scanning their targets' reaches per lookup. Memory stays bounded; CPU degrades only past both budgets. Gives `find-export-sites` its `to_file` / `to_name` / `truncated`.

| Column    | Type    | Description                                          |
| --------- | ------- | ---------------------------------------------------- |
| from_file | TEXT FK | Re-exporting file (PK part 1)                        |
| from_name | TEXT    | Name as exported from `from_file` (PK part 2)        |
| to_file   | TEXT    | Terminal definition site (or last reachable file)    |
| to_name   | TEXT    | Name at the terminal                                 |
| hops      | INTEGER | Chain length walked                                  |
| truncated | INTEGER | 1 if the walk could not establish a terminal binding |

### `module_cycles` — Files participating in import cycles (`STRICT`)

SCCs of size ≥ 2 from `dependencies`. Computed via Tarjan after each index pass that changes edges, once per `kind`: over static imports, then with lazy ones, then with type-only ones. A file is listed with the first group that it is in. Non-cyclic files have no row.

| Column     | Type    | Description                                                                  |
| ---------- | ------- | ---------------------------------------------------------------------------- |
| file_path  | TEXT PK | FK → `files(path)` CASCADE                                                   |
| cycle_id   | INTEGER | Per-PR auto-numbered cycle id (shared across cycle members)                  |
| cycle_size | INTEGER | Number of files in the cycle, also those listed with a stronger kind         |
| kind       | TEXT    | Weakest import that the cycle needs: `static`, `lazy` (`import()`) or `type` |
| path       | TEXT    | Shortest way from the file back to itself: `a.ts -> b.ts -lazy-> a.ts`       |

### `dynamic_imports` — Dynamic `import()` sites (`STRICT`)

| Column         | Type       | Description                                                           |
| -------------- | ---------- | --------------------------------------------------------------------- |
| id             | INTEGER PK | Auto-increment row id                                                 |
| file_path      | TEXT FK    | Containing file                                                       |
| line_start     | INTEGER    | 1-based line of the module specifier token                            |
| column_start   | INTEGER    | 0-based column of the specifier start                                 |
| source_kind    | TEXT       | `literal` / `template` / `expression`                                 |
| source_text    | TEXT       | Specifier text (literal value, template source, or expression source) |
| resolved_path  | TEXT       | Project-relative path when `source_kind = 'literal'` and resolvable   |
| in_async_fn    | INTEGER    | 1 when the import sits inside an async function body                  |
| scope_local_id | INTEGER    | Enclosing scope (joins `scopes.local_id`; `0` = module)               |

### `jsx_elements` / `jsx_attributes` — JSX substrate (`STRICT`)

Every JSX element and attribute in `.tsx`/`.jsx` files and in `.js`/`.mjs`/`.cjs` files that use JSX (parsed with JSX enabled, see the parser section). `parent_element_id` is filled in a post-insert pass within the file. Fragments use `is_fragment = 1` and empty `component_name`.

| Column (elements) | Type       | Description                            |
| ----------------- | ---------- | -------------------------------------- |
| component_name    | TEXT       | Tag name as written (`Sidebar.Tab`)    |
| namespace_prefix  | TEXT       | `Sidebar` in `Sidebar.Tab`, else NULL  |
| is_self_closing   | INTEGER    | 1 for `<Foo />`                        |
| is_fragment       | INTEGER    | 1 for `<>…</>`                         |
| is_lowercase      | INTEGER    | 1 for native HTML tags (no dot or `:`) |
| parent_element_id | INTEGER FK | Parent element row                     |
| children_count    | INTEGER    | Direct JSX child element count         |

| Column (attributes) | Type | Description                                                |
| ------------------- | ---- | ---------------------------------------------------------- |
| element_id          | FK   | Owning `jsx_elements.id`                                   |
| name                | TEXT | As written: `id`, `data-id`, `xlink:href`                  |
| value_kind          | TEXT | `string` / `expression` / `boolean` / `spread` / `element` |

### `evented_calls` — EventEmitter dispatch substrate (`STRICT`)

Statically resolvable `on` / `addListener` / `once` / `prependListener` registrations and `emit` sites. `receiver` is the flattened callee path (`bus`, `this.events`, `app.bus`); `receiver_key` is its scope-qualified identity (declaring scope for locals, enclosing class for `this.x`), which synthesis joins on so same-named receivers in different scopes stay distinct. `receiver_import` carries the local import binding when the receiver root _is_ a module import — the only cross-file identity. `event_name` is a string literal (or substitution-free template literal) or a `const` with a string-literal initializer visible from the call site's scope. `handler_name` / `handler_kind` describe registration handlers (`identifier` vs `inline`; NULL on `emit` rows); registrations whose handler identifier does not bind to a callable declaration or import in scope are not recorded (a constructor parameter binds only inside the constructor body, never in sibling methods). Sites with a dynamic event name, a member-expression handler, or a non-path receiver are not recorded. Consumed by `synthesizeCallbackCalls` when `synthesis.heuristicCalls` is on; see [§ `calls`](#calls--function-scoped-call-edges-one-row-per-call-strict).

| Column          | Type | Description                                                                    |
| --------------- | ---- | ------------------------------------------------------------------------------ |
| method          | TEXT | `on` / `addListener` / `once` / `prependListener` / `emit`                     |
| receiver        | TEXT | Flattened callee receiver path                                                 |
| receiver_key    | TEXT | Scope-qualified receiver identity (same-file joins)                            |
| receiver_import | TEXT | Local import name when the receiver root is a bare imported binding; else NULL |
| event_name      | TEXT | Resolved literal event name                                                    |
| handler_name    | TEXT | Handler identifier; NULL for inline functions and `emit` rows                  |
| handler_kind    | TEXT | `identifier` / `inline`; NULL on `emit` rows                                   |
| caller_name     | TEXT | Enclosing function at the call site (same shape as `calls`)                    |
| caller_scope    | TEXT | Dot-joined scope path at the call site                                         |

### `async_calls` / `try_catch` / `decorators` / `jsdoc_tags` — Behavioral substrate (`STRICT`)

| Table         | Flagship signal                                                                |
| ------------- | ------------------------------------------------------------------------------ |
| `async_calls` | `AwaitExpression` sites with `in_loop` / `in_try` context stack                |
| `try_catch`   | `TryStatement` shape + `catch_is_empty` / `catch_logs_only` / `catch_rethrows` |
| `decorators`  | Decorator name + `target_kind`; `target_symbol_id` linked post-insert          |
| `jsdoc_tags`  | Structured tags (`@param`, `@throws`, …) per symbol from `doc_comment`         |

### `runtime_markers` — Operational signals (`STRICT`)

Every `console.*` call, `debugger` statement, `throw` statement, and `process.env.X` access. Powers `find-leftover-console` + `env-var-audit`.

| Column         | Type       | Description                                                                                        |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| id             | INTEGER PK | Auto-increment row id                                                                              |
| file_path      | TEXT FK    | Containing file                                                                                    |
| kind           | TEXT       | `console` / `debugger` / `throw` / `process-env`                                                   |
| line_start     | INTEGER    | 1-based line                                                                                       |
| column_start   | INTEGER    | 0-based column of the start token                                                                  |
| column_end     | INTEGER    | One-past-last column                                                                               |
| detail         | TEXT       | Method name for `console`, env-var name for `process-env`, truncated thrown expression for `throw` |
| scope_local_id | INTEGER    | Enclosing scope (joins `scopes.local_id`)                                                          |

### `test_suites` — describe / it / test / suite blocks (`STRICT`)

Per-block extraction with skip/only/todo flags + framework detection from imports.

| Column          | Type       | Description                                                                                  |
| --------------- | ---------- | -------------------------------------------------------------------------------------------- |
| id              | INTEGER PK | Auto-increment row id                                                                        |
| file_path       | TEXT FK    | Containing file                                                                              |
| name            | TEXT       | Title; its source text when not a string (then only in a test file, by function or modifier) |
| kind            | TEXT       | `describe` / `it` / `test` / `suite` / `context`                                             |
| line_start      | INTEGER    | 1-based                                                                                      |
| line_end        | INTEGER    | 1-based                                                                                      |
| parent_suite_id | INTEGER    | FK → `test_suites(id)` CASCADE for nested describes; NULL at top level                       |
| is_skipped      | INTEGER    | 1 for `.skip`, `.fixme`, `xit`, `xtest`, `xdescribe`                                         |
| is_only         | INTEGER    | 1 for `.only` modifier                                                                       |
| is_todo         | INTEGER    | 1 for `.todo` modifier                                                                       |
| is_conditional  | INTEGER    | 1 for `.skipIf` / `.runIf`: the condition decides whether it runs                            |
| framework       | TEXT       | `vitest` / `jest` / `bun-test` / `node-test` / `mocha` / `unknown` (detected from imports)   |

### `css_variables` — CSS custom properties (design tokens) (`STRICT`)

| Column      | Type       | Description                                   |
| ----------- | ---------- | --------------------------------------------- |
| id          | INTEGER PK | Auto-increment row id                         |
| file_path   | TEXT FK    | CSS file containing the variable              |
| name        | TEXT       | Variable name (e.g. `--blue-50`)              |
| value       | TEXT       | Parsed value (e.g. `rgb(215, 225, 242)`)      |
| scope       | TEXT       | Where defined: `:root`, `@theme`, or selector |
| line_number | INTEGER    | Line number (1-based)                         |

### `css_classes` — CSS class definitions (`STRICT`)

| Column      | Type       | Description                     |
| ----------- | ---------- | ------------------------------- |
| id          | INTEGER PK | Auto-increment row id           |
| file_path   | TEXT FK    | CSS file containing the class   |
| name        | TEXT       | Class name (without `.` prefix) |
| is_module   | INTEGER    | 1 if from a `.module.css` file  |
| line_number | INTEGER    | Line number (1-based)           |

### `css_keyframes` — `@keyframes` animation definitions (`STRICT`)

| Column      | Type       | Description                       |
| ----------- | ---------- | --------------------------------- |
| id          | INTEGER PK | Auto-increment row id             |
| file_path   | TEXT FK    | CSS file containing the keyframes |
| name        | TEXT       | Animation name                    |
| line_number | INTEGER    | Line number (1-based)             |

### `markers` — TODO/FIXME/HACK/NOTE comments (extracted from all file types) (`STRICT`)

| Column       | Type       | Description                             |
| ------------ | ---------- | --------------------------------------- |
| id           | INTEGER PK | Auto-increment row id                   |
| file_path    | TEXT FK    | File with the marker                    |
| line_number  | INTEGER    | Line number                             |
| kind         | TEXT       | `TODO`, `FIXME`, `HACK`, or `NOTE`      |
| content      | TEXT       | Comment text                            |
| column_start | INTEGER    | 0-based byte column of the marker token |
| column_end   | INTEGER    | One-past-last column                    |

### `suppressions` — Opt-in recipe suppression markers (`STRICT`)

Parsed from `// codemap-ignore-next-line <recipe-id>` and `// codemap-ignore-file <recipe-id>` comments (also `#`, `--`, `<!--`, `/*` leaders for non-JS files). Recipes opt in via `LEFT JOIN suppressions s ON s.file_path = … AND s.recipe_id = '<id>' AND (s.line_number = 0 OR s.line_number = <row's line>) WHERE s.id IS NULL`. Stays consistent with the "no opinionated rule engine" floor — no severity, no suppression-by-default, no universal-honor; the suppression is consumer-chosen substrate.

| Column      | Type       | Description                                                                                        |
| ----------- | ---------- | -------------------------------------------------------------------------------------------------- |
| id          | INTEGER PK | Auto-increment row id                                                                              |
| file_path   | TEXT FK    | File the directive lives in                                                                        |
| line_number | INTEGER    | `> 0` = next-line scope (the suppressed line); `0` = file scope (suppress anywhere in `file_path`) |
| recipe_id   | TEXT       | Recipe id the directive targets (e.g. `untested-and-dead`)                                         |

### `meta` — Key-value metadata (`STRICT, WITHOUT ROWID`)

| Column | Type    | Description                                                                                  |
| ------ | ------- | -------------------------------------------------------------------------------------------- |
| key    | TEXT PK | e.g. `schema_version`, `last_indexed_commit`, `indexed_at`, `fts5_enabled`, `clones_enabled` |
| value  | TEXT    | Stored value                                                                                 |

The `fts5_enabled` key tracks the FTS5 toggle state at the last reindex; a run with another setting becomes a full rebuild, so that `source_fts` holds every file. `clones_enabled` does the same for the clone tables — only a full pass tokenises every file, so the toggle change has to rebuild rather than fill a partial cache. `index_settings` holds the `fts5` and `clones` that the index was built with, what the config file said, and when the process read it (`src/application/index-settings.ts`). Every freshness check and every run goes through it: what `--with-fts` or `--with-clones` turned on stays on, also through `--full`, until that setting changes in the config file; a changed setting makes the next query rebuild the index; and a server that read the config before its last change follows the index instead of rebuilding it back. `resolution_coverage` holds the JSON import-resolution snapshot from the last index run so `context` and `index_freshness` read it without scanning `imports`. `index_coverage` marks a scoped (partial) index (`full` when absent), and `index_coverage_anchors` / `index_coverage_files` / `index_coverage_include_set` record which anchor values and files the scoped plans covered and the include-set size at the time, so `index_freshness.coverage` can report the ratio — see [§ Scoped indexing](#scoped-indexing). A partial index deliberately has no `last_indexed_commit`: that absence is what forces a whole-repo run to rebuild first.

### `source_fts` — Opt-in FTS5 virtual table over file content

Always created (near-zero space when empty); populated by the indexer only when the resolved config has FTS5 enabled (`.codemap/config.ts` `fts5: true` OR `--with-fts` CLI flag at index time). Tokenizer `porter unicode61` (Porter stemmer over Unicode-aware tokeniser; ~3× smaller than the trigram alternative). `file_path UNINDEXED` skips tokenising paths since filtering is exact via `WHERE file_path = ?`.

| Column    | Type           | Description                                                                |
| --------- | -------------- | -------------------------------------------------------------------------- |
| file_path | TEXT UNINDEXED | Project-relative path; matches `files.path`                                |
| content   | TEXT           | Verbatim file source — UTF-8 text, no normalisation beyond the tokeniser's |

CLI: `codemap --with-fts` enables it until `fts5` changes in the config; the change of the setting forces a full rebuild. Stderr telemetry `[fts5] source_fts populated: <N> files / <X> KB` on first populate.

### `query_baselines` — Saved query result snapshots (user data) (`STRICT`)

User-facing baselines saved by `codemap query --save-baseline`, replayed by `codemap query --baseline` for diffs (added / removed rows). Lives next to the index tables so the entire codemap state stays in one SQLite file — no parallel JSON snapshot files. **Intentionally absent from `dropAll()`** so `--full` and `SCHEMA_VERSION` rebuilds preserve baselines (only index tables get dropped).

| Column     | Type    | Description                                                                               |
| ---------- | ------- | ----------------------------------------------------------------------------------------- |
| name       | TEXT PK | User-supplied name; defaults to the `--recipe` id (ad-hoc SQL must pass an explicit name) |
| recipe_id  | TEXT    | The `--recipe` id when known; NULL for ad-hoc SQL                                         |
| sql        | TEXT    | The SQL that produced the snapshot (replayable; useful when re-running on a new branch)   |
| rows_json  | TEXT    | Filled query rows as JSON; diff identity is the recipe identity or exact row JSON         |
| row_count  | INTEGER | Cached length of `rows_json` for fast `--baselines` listing                               |
| git_ref    | TEXT    | `git rev-parse HEAD` at save time, or NULL when not a git working tree                    |
| created_at | INTEGER | `Date.now()` at save time (epoch ms)                                                      |

### `coverage` — Statement coverage (user data) (`STRICT, WITHOUT ROWID`)

Statement-level coverage ingested by `codemap ingest-coverage <path>` from Istanbul JSON, LCOV, or V8 runtime (`NODE_V8_COVERAGE=...` directory via `--runtime`). Joinable to `symbols` for "what's untested?" queries. Same lifecycle posture as `query_baselines`: **intentionally absent from `dropAll()`** so `--full` and `SCHEMA_VERSION` rebuilds preserve user ingest. V8 ingest is local-only — no SaaS aggregation. MCP/HTTP **`ingest_coverage`** passes `confineToRoot` — the input path, the resolved artifact inside a directory payload, and every `coverage-*.json` under a `--runtime` directory must resolve inside the project root (string, symlink, and realpath checks), else the ingest is refused before the read; the CLI keeps local-trust reads. **Payload-named paths are confined on every transport:** a V8 dump's `script.url` is content the caller controls (an MCP agent's own `apply` tools write dumps, and repos carry committed ones), so `ingestV8` runs each `file://` URL through the same `resolveConfinedPayloadPath` check before its `readFileSync` — an out-of-root or symlinked-out script is skipped without being opened and counted in `skipped.outside_root`. Istanbul `path` keys and LCOV `SF:` records are never opened by the parser, so they need no read check: they are projected to project-relative paths and rows naming a path outside the root are dropped into `skipped.unmatched_files` / `skipped.outside_root`.

Natural-key PK `(file_path, name, line_start)` — deliberately **not** a FK to `symbols.id`. `symbols.id` is `INTEGER PRIMARY KEY AUTOINCREMENT`; on `--full` reindex `dropAll()` drops `symbols` and `createTables()` recreates it with fresh ids. A FK with `ON DELETE CASCADE` would wipe every coverage row on every full rebuild, and the recreated symbols wouldn't match the old ids anyway. Natural key sidesteps the entire CASCADE hazard. Trade-off: orphan rows when a file is deleted from the project — cleaned by `DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)` at the end of every ingest.

Three meta keys (`coverage_last_ingested_at` / `_path` / `_format`) record freshness — single ingest at a time, so format is meta-level not per-row.

| Column           | Type    | Description                                                                                              |
| ---------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| file_path        | TEXT PK | Project-relative path; matches `symbols.file_path`. Forward-slashed (Windows paths normalised on ingest) |
| name             | TEXT PK | Function or method name (matches `symbols.name`), or `<module>` for the statements outside every one     |
| line_start       | INT PK  | Its starting line (matches `symbols.line_start`); 0 for `<module>`. Disambiguates re-declared names      |
| coverage_pct     | REAL    | Percentage 0.0–100.0; `NULL` when `total_statements = 0` (zero-statement scope; not the same as 0%)      |
| hit_statements   | INTEGER | Count of statements with `s[id] > 0` after the innermost-wins projection                                 |
| total_statements | INTEGER | Count of statements (LCOV and V8: lines) counted for this row                                            |

Bundled recipes consuming the table — `untested-and-dead`, `files-by-coverage`, `worst-covered-exports`. Each ships a frontmatter `actions` block (per PR #26) so agents see follow-up hints with `--json` output.

### `file_churn_ingest` — Ingested churn (user data) (`STRICT`)

Preserved copy of the churn rows ingested by hand: `codemap ingest-churn <file>` (and MCP/HTTP `ingest_churn`). `file_churn` is dropped on every `--full` / `SCHEMA_VERSION` rebuild and re-filled from Git, so manual rows with no Git history (or no configured `churn.file`) had no source to restore them from (#380). This table has **no FK** (so `DROP TABLE files` cannot CASCADE it away) and is **intentionally absent from `dropAll()`**, joining the `query_baselines` / `coverage` user-data precedent.

`fillIngestedChurnGaps` (`src/db.ts`) is the only writer that copies these rows into `file_churn`, and it can never override: `INSERT OR IGNORE` on the `file_churn` PK means a row appears (tagged `source = 'manual'`) only for a path no derived writer covered. It runs after every derived write — `replaceFileChurn` (full rebuild, config `churn.file`) and `mergeFileChurnForPaths` (incremental scope) call it themselves — and on the passes that write no derived rows (Git unavailable, `git log` failed), where the derived rows already in the table survive untouched. A pass that proves the checkout is not a Git work tree is the exception (see below): it clears them first, because nothing can recompute them. The fill filters to paths in `files`, so a thin or empty pass (narrowed `include` globs, empty checkout, wrong root) hides rows instead of destroying them — **this table is never pruned against the `files` snapshot**, unlike the derived `file_churn` rows. The survival guarantee is about rows, not about a refresh: a manual row survives every rebuild as long as it is in this table, and a `codemap ingest-churn` that omits it replaces the set and removes it — last ingest wins, exactly as before #380.

`codemap ingest-churn` replaces the whole ingested set, matching the pre-#380 "last ingest wins" semantics. It deletes only `file_churn` rows tagged `source = 'manual'` and then gap-fills, so re-ingested values show up immediately, a smaller set removes only manual rows, and Git/config rows are never touched. Config `churn.file` is deliberately **not** copied here — it is re-read every pass and must stay derived (`source = 'config'`), so config edits still take effect. There is no `meta.churn_source` marker: provenance lives on each `file_churn` row, because the invoked writer is not necessarily the writer of the rows that survived.

`codemap ingest-churn` normalizes every payload `file_path` before writing (project-relative POSIX key through the same `toProjectRelative` projection coverage ingestion uses: absolute paths under the root are relocated, `./` prefixes stripped, Windows separators folded; anything that resolves outside the root is dropped, since it can never be an indexed path). A manual payload whose rows _all_ miss a non-empty index is then **refused** with the preserved set untouched — `no row matching an indexed file; check the paths are project-relative` — because a mis-pointed payload is far likelier than an index that shares no file with it, and it would otherwise wipe manual churn that currently applies. Otherwise it stores the whole payload, including paths the current index snapshot does not list: only the gap fill filters to indexed paths, so a narrowed `include` or sparse checkout cannot destroy a row — widening the scope brings it back. Its output (CLI `--json`, MCP `ingest_churn`, HTTP `POST /tool/ingest_churn`) reports `preserved_unindexed` for those kept rows and `shadowed`, the preserved rows a Git/config row currently covers, so a caller whose values cannot apply is told instead of seeing a silent no-op. Rows normalization discards — paths that resolve outside the root, and later spellings of a path an earlier row already claimed — are counted in `dropped_paths` on the same three surfaces, so they never vanish from the totals unannounced. A payload whose every row normalizes away is **not** `no-indexed-rows`: it contributes no path at all, so a config `churn.file` in that state counts as broken (see below) instead of keeping stale `config` rows. The human-readable CLI line says the rows are preserved, never skipped.

A full refresh in a checkout that is genuinely not a Git work tree — `git rev-parse --show-toplevel` answers `not a git repository (or any of the parent directories)` — or whose `churn.file` was removed, clears every derived row (`source <> 'manual'`, Git **and** config), because no later pass can recompute them and a `DELETE`-less table would keep scoring a removed config file's churn forever. A Git that merely cannot answer is a different case: a missing binary, a `safe.directory` / dubious-ownership refusal, an unreadable `.git`, or a linked worktree whose git dir is momentarily unavailable (`not a git repository: <gitdir>`, which `probeGitWorkTree` classifies as `unavailable`, never `not-a-repository`) keeps its derived rows, exactly like a failed `git log`, because that loss may be transient.

A `churn.file` that is still configured but no longer loads gets the narrower version of the same rule, and only on a full refresh: `refreshFileChurn` deletes only its own `source = 'config'` rows, then still runs the Git branch — with the broken file excluded from that branch's fallback — because a checkout that is not a Git work tree cannot reproduce its stale `git` rows either, and the pass reports the config failure it started with. A deleted or unreadable config therefore cannot keep scoring stale churn, and preserved manual rows fill the gaps. Three limits keep that from destroying rows a later pass would restore: a scoped (`codemap --files`), incremental, deletion-only or idle pass never clears derived rows, because it never recomputed all of them (`ingestFileChurnFromGit` clears only on `mode === "full"`); a file that loads but shares no path with the current index (a narrowed `include`, a thin or empty index) is not broken, so its rows stay; and a payload whose every path normalizes away is broken rather than empty-after-filtering, so it clears like an unreadable one. Preserved manual rows then fill the gaps.

| Column           | Type    | Description                                            |
| ---------------- | ------- | ------------------------------------------------------ |
| file_path        | TEXT PK | Project-relative path; matches `file_churn.file_path`  |
| commit_count     | INTEGER | Distinct commits touching the file in the ingest       |
| weighted_commits | REAL    | Recency-weighted commit count from the ingest          |
| lines_added      | INTEGER | Sum of added lines from the ingest                     |
| lines_removed    | INTEGER | Sum of removed lines from the ingest                   |
| last_commit_at   | TEXT    | ISO timestamp of the most recent commit, or NULL       |
| churn_trend      | TEXT    | `"accelerating"` \| `"stable"` \| `"cooling"`, or NULL |
| computed_at      | TEXT    | ISO timestamp when the ingest ran                      |

### `recipe_recency` — Per-recipe last-run + run-count (user data) (`STRICT, WITHOUT ROWID`)

Tracks `last_run_at` (epoch ms) + `run_count` per recipe id so agent hosts can rank live recipes ahead of historic ones. Surfaces inline on `recipes --json` and the matching `codemap://recipes` / `codemap://recipes/{id}` MCP resources (live read every call — the resource cache was dropped to avoid freezing recency at first-read for the server-process lifetime). Same lifecycle posture as `query_baselines` / `coverage`: **intentionally absent from `dropAll()`** so `--full` and `SCHEMA_VERSION` rebuilds preserve user-activity history. Local-only — no upload primitive ever ships (resists telemetry-creep PRs by construction).

Write paths call `tryRecordRecipeRun` (the failure-isolated wrapper around `recordRecipeRun`) from `application/recipe-recency.ts`: `handleQueryRecipe` in `application/tool-handlers.ts` (covers MCP + HTTP for generic recipes), `handleTrace` (MCP + HTTP for bundled `call-path`), and the CLI paths `runQueryCmd` in `cli/cmd-query.ts` (each keys success locally — `runQueryCmd`'s finally-block uses a `recipeQuerySucceeded` flag, NOT `process.exitCode`, so `--ci`'s deliberate exit-1-on-findings is recognised as success). Counts only successful runs; recency-write failures are swallowed with a stderr `[recency] write failed: <reason>` warning so they NEVER block the recipe response. The 90-day rolling window is enforced eagerly on the write path (single indexed `DELETE` inside `recordRecipeRun` before the upsert); reads filter at SELECT time (`WHERE last_run_at >= cutoff`) and never mutate the DB so the catalog stays side-effect free for `recipes --json` and the MCP `codemap://recipes` resources.

Default ON; opt-out via `.codemap/config` `recipeRecency: false` (short-circuits before any DB write — no rows ever land). `recipe_id` is loose — matches bundled or project-recipe ids (no `recipes` SQLite table to FK against; project-shadow rows share the bundled row, since only one version is ever reachable per id).

| Column      | Type    | Description                                                                              |
| ----------- | ------- | ---------------------------------------------------------------------------------------- |
| recipe_id   | TEXT PK | Recipe id (matches `QUERY_RECIPES` keys + project-recipe ids in `<state-dir>/recipes/`). |
| last_run_at | INTEGER | Epoch ms of the last successful run.                                                     |
| run_count   | INTEGER | Cumulative successful runs (incremented per call). `INTEGER` wraparound is theoretical.  |

`idx_recipe_recency_last_run` on `last_run_at` keeps both the eager-on-write prune (`DELETE WHERE last_run_at < cutoffMs` inside `recordRecipeRun`) and the read-time filter (`WHERE last_run_at >= cutoffMs` inside `loadRecipeRecency`) indexed scans as project-recipe counts grow. **Boundary discipline (write-path)**: only `application/tool-handlers.ts` + `cli/cmd-query.ts` + `cli/cmd-affected.ts` (+ the test file) may import `tryRecordRecipeRun` / `recordRecipeRun` — re-runnable forbidden-edge query at [§ Boundary verification — `recipe_recency` write path](#boundary-verification--recipe_recency-write-path). **Read-path** (`enrichWithRecency` / `loadRecipeRecency`) is unrestricted — any catalog renderer can import it (today: `cmd-recipes.ts` for `recipes --json`, `application/resource-handlers.ts` for `codemap://recipes` + `codemap://recipes/{id}`).

### `boundary_rules` — Architecture-boundary rules (config-derived) (`STRICT, WITHOUT ROWID`)

Reconciled from `.codemap/config.ts` `boundaries: [...]` on every index pass via `reconcileBoundaryRules` in `db.ts`; the wiring lives in `application/run-index.ts` right after `createSchema`. Empty when the user declares no boundaries. The bundled `rule-violations` recipe reports the imports that match a rule, as `kind = 'boundary'`. It reads `imports`, `exports` and `dynamic_imports` instead of `dependencies`, because an edge has no line.

Dropped on every `--full` / `SCHEMA_VERSION` rebuild like the other index tables — the next index pass re-fills it from config, so no migration is needed when the schema bumps. Distinct from `query_baselines` / `coverage` / `file_churn_ingest`: those are user data and survive rebuilds; `boundary_rules` is config data and is rebuilt deterministically.

| Column    | Type    | Description                                                                                                                                                                   |
| --------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| name      | TEXT PK | Stable identifier from config — surfaced in recipe rows and SARIF message bodies.                                                                                             |
| from_glob | TEXT    | SQLite `GLOB` pattern matched against the file doing the import.                                                                                                              |
| to_glob   | TEXT    | SQLite `GLOB` pattern matched against the indexed file being imported.                                                                                                        |
| action    | TEXT    | `'deny'` or `'allow'` (CHECK constraint). v1 recipe filters on `action = 'deny'`; `'allow'` reserves the slot for future whitelist semantics. Defaults to `'deny'` in config. |

Keep this table tiny by construction — one row per declared boundary. Glob complexity stays in SQLite's `GLOB` (`*` / `?` / `[abc]`); rich shapes (layer ordering, element-type rules, except-self) compile down to extra `boundary_rules` rows or stay user-side per Moat A.

### `banned_import_rules` / `banned_call_rules` — Rule packs (config-derived) (`STRICT, WITHOUT ROWID`)

Reconciled from `.codemap/config.ts` `rules: [...]` on every index pass via `reconcileRulePacks` in `db.ts` (same `run-index.ts` finally block as `boundary_rules`). One table per rule kind; empty when the user declares no rules. The bundled `rule-violations` recipe joins `banned_import_rules` against `imports` — matching `imports.source` **or** `imports.resolved_path` independently, so a rule naming `./log` still fires when that import also resolved to a file — plus barrel re-exports read from `exports.re_export_source` (`export … from`, `export * from`) and literal `import()` from `dynamic_imports`, and `banned_call_rules` against `calls` (AST edges only; `provenance = 'heuristic'` excluded), both via SQLite `GLOB`. `from` defaults to `*` (every indexed file) and `message` to `NULL` in the resolver. Every kind, `boundary_rules` included, honors `// codemap-ignore-{next-line,file} rule-violations` through one `suppressions` LEFT JOIN. Rows alias the match line to `line_start`, so `--format sarif|annotations|codeclimate` works out of the box; `matched_via` (`import` | `re-export` | `lazy`) says how the module is imported. The param `kind` picks one kind of rule.

Re-exports are matched at statement granularity: `exports` carries one row per exported name, but every name row of an `export { … } from "mod"` shares `exports.statement_line_start`, so the recipe's barrel branch selects `DISTINCT` on that column — one row per statement — and checks suppressions against it. A `codemap-ignore-next-line` above `export {` therefore reaches every name in the wrapped statement.

Dropped on every `--full` / `SCHEMA_VERSION` rebuild like the other index tables — config is the source of truth, so no row migration is needed. Both tables are additive and config-derived, so a v41 index that predates them is **not** a rebuild trigger: `createTables` recreates them with `CREATE TABLE IF NOT EXISTS` on the next ordinary pass and the same pass reconciles them from config. Only the generated artifacts under `.codemap/` (`index.db`, the lock file) are gitignored — the config declaring `rules` and any `<state-dir>/recipes/` are tracked source, so a rules edit normally does reach the git diff. The resolved `rules` set is still a component of `meta.index_fingerprint`, which is what makes an auto-indexing query refresh the tables after a config edit that arrives without a git diff (untracked state dir, config outside the work tree, index written before rule packs existed).

| Column (`banned_import_rules`) | Type    | Description                                                                                                     |
| ------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------- |
| name                           | TEXT PK | Stable identifier from config — surfaced as `rule_name` in `rule-violations` rows.                              |
| from_glob                      | TEXT    | SQLite `GLOB` matched against `imports.file_path` (the file doing the import). `*` when config omits `from`.    |
| source_glob                    | TEXT    | SQLite `GLOB` matched against `imports.source` or `imports.resolved_path` (the module specifier or its target). |
| message                        | TEXT    | Optional rule message surfaced verbatim on every matching row; `NULL` when config omits it.                     |

| Column (`banned_call_rules`) | Type    | Description                                                                                 |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| name                         | TEXT PK | Stable identifier from config — surfaced as `rule_name` in `rule-violations` rows.          |
| from_glob                    | TEXT    | SQLite `GLOB` matched against `calls.file_path`. `*` when config omits `from`.              |
| callee_glob                  | TEXT    | SQLite `GLOB` matched against `calls.callee_name` (e.g. `console.log`, `eval`).             |
| message                      | TEXT    | Optional rule message surfaced verbatim on every matching row; `NULL` when config omits it. |

Keep both tables tiny by construction — one row per declared rule. `name` is unique per kind, enforced by the config schema (`rules.<i>.name`) so a duplicate is a config error, not a raw UNIQUE failure mid-index. Glob complexity stays in SQLite's `GLOB`; richer predicates (allowlists, exceptions, verdicts) are out of scope — rows are predicates for gates and agents to interpret ([Moat A](./roadmap.md#moats-load-bearing)).

### `clone_token_streams` — Normalised token streams (opt-in) (`STRICT, WITHOUT ROWID`)

Per-file token stream for clone detection, written only when the resolved config has `clones.enabled` (config `clones.enabled: true` or `--with-clones` at index time). Keyed by **`content_hash`** — the same SHA-256 `files.content_hash` — so an unchanged file is never re-tokenised, identical files share one row, and a rename reuses the stream. `mode` is part of the key because a stream is normalised per mode. `tokens` / `lines` are JSON arrays: `tokens[i]` is the normalised token at 1-based `lines[i]`, which is what lets the derived pass map a span back to a line range without the source.

| Column       | Type          | Description                                                                                         |
| ------------ | ------------- | --------------------------------------------------------------------------------------------------- |
| content_hash | TEXT PK (1/2) | SHA-256 of the raw file bytes — the same value `files.content_hash` holds.                          |
| mode         | TEXT PK (2/2) | `strict` today; `renamed` / `loose` are declared in the CHECK constraint so #333 is additive.       |
| token_count  | INTEGER       | Number of normalised tokens, so `SUM(token_count)` answers "tokens tokenised" without parsing JSON. |
| tokens       | TEXT          | JSON array of normalised token strings.                                                             |
| lines        | TEXT          | JSON array of 1-based line numbers, one per token.                                                  |

Tokens come from the **existing** `parseSync` AST (`src/extractors/clone-tokens.ts`), not a lexer: a second `Visitor` pass over `result.program` emits identifiers, literals, operators and statement kinds, and drops whitespace, punctuation and comments. The pass runs only when `ParseContext.collectCloneTokens` is set, so a default (clones-off) run pays neither a second parse nor a tokenisation walk. `pruneCloneTokenStreams` drops rows whose content hash no indexed file has any more.

### `package_entries` — What each `package.json` names (derived) (`STRICT`)

Rewritten by `persistPackageEntries` (`src/application/package-entries.ts`) on every index run that changes something. `declared_in` is a `package.json`. `kind` is `package` (one row per manifest, with its name in `package_name`) or `export` (a file that `exports`, `main`, `module` or `types` leads to, in `file_path`; a subpath with `*` has one row for each file, with its real subpath).

Two views go with it: `test_files` and `framework_entry_files`, which the dead-code and copied-code recipes share.

### `clone_groups` / `clone_instances` — Clone detection (derived) (`STRICT`)

Recomputed from `clone_token_streams` by `persistCloneDetection` (`src/application/clone-detection.ts`) on **every** index pass while `clones.enabled` is on — full or incremental — so recipes never read a half-updated clone snapshot ([No split-brain incremental index](./roadmap.md#floors-v1-product-shape)). Empty when the toggle is off: no tokenisation, no rows.

The pass concatenates every cached stream into one integer array with a **separator unique to each file** (so no repeated run can cross a file boundary), builds a **suffix array** by prefix doubling (O(n log n)), computes the **LCP array** with Kasai's algorithm, and enumerates the LCP-intervals (suffix-tree internal nodes). Each interval is a right-maximal repeat; an interval is kept when it holds at least `clones.minTokens` code tokens (`/` closes, `f:*` field markers and `hole` are matched but do not count), has at least two occurrences, is **left-maximal** (occurrences are not all preceded by the same token — that longer run is the one worth reporting), and is not contained in an already-kept group (containment pruning kills nested sub-repeats). Runs repeated more than 100 times are skipped as boilerplate, and at most 500 groups are stored.

Group ids and instance order are assigned deterministically — groups by `(token_length desc, instance_count desc, first instance)`, instances by `(file_path, token_start)` — so two runs over the same tree write byte-identical rows and goldens stay stable.

| Column (`clone_groups`) | Type       | Description                                                                                         |
| ----------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| id                      | INTEGER PK | Deterministic rank of the group in the detection pass, starting at 1.                               |
| mode                    | TEXT       | Matching mode recorded on the group (`strict` today).                                               |
| token_length            | INTEGER    | Length of the repeated run in code tokens (`>= clones.minTokens`; `/`, `f:*`, `hole` do not count). |
| instance_count          | INTEGER    | Number of occurrences (files × positions) in the group.                                             |

| Column (`clone_instances`) | Type       | Description                                                                      |
| -------------------------- | ---------- | -------------------------------------------------------------------------------- |
| id                         | INTEGER PK | Insertion order — groups in rank order, instances by `(file_path, token_start)`. |
| group_id                   | INTEGER    | FK → `clone_groups.id` (`ON DELETE CASCADE`).                                    |
| file_path                  | TEXT       | FK → `files.path` (`ON DELETE CASCADE`).                                         |
| line_start / line_end      | INTEGER    | 1-based span of the run in the file — the range to hand to `snippet`.            |
| token_start                | INTEGER    | 0-based index of the first token in that file's stream.                          |
| token_length               | INTEGER    | Token count of this instance (equals the group's `token_length`).                |

Both tables are additive and derived, so a v41 index that predates them is **not** a rebuild trigger. The toggle itself is: `meta.clones_enabled` records the state at the last reindex and a mismatch upgrades the next incremental run to a full rebuild, because only a full pass tokenises every file. Bundled recipe `clones` (groups with instances) is documented in [`templates/recipes/clones.md`](../templates/recipes/clones.md); ranking files by duplicated code is `clone-hotspots` ([`templates/recipes/clone-hotspots.md`](../templates/recipes/clone-hotspots.md)); `duplicates` stays the whole-function structural matcher.

### Indexes

All tables have covering indexes tuned for AI agent query patterns. See [Covering indexes](#covering-indexes) and [Partial indexes](#partial-indexes) for the full list.

## Parsers

### TypeScript/TSX — `parser.ts` (`oxc-parser`)

Uses the Rust-based `oxc-parser` via NAPI bindings to parse TypeScript/TSX/JS/JSX files into an AST. Extracts:

- **Symbols**: Functions, arrow functions, classes, interfaces, type aliases, enums — with reconstructed signatures including generic type parameters (e.g. `<T extends Base>`), return type annotations (e.g. `: Promise<void>`), class/interface heritage (`extends`, `implements`). Methods, properties, getters, and setters of classes and interfaces are extracted as individual symbols with `parent_name` pointing to their class or interface. So are functions stored under a fixed member name of an object (`method`, `getter`, `setter`), with `parent_name` pointing to the function around them
- **JSDoc**: Leading `/** … */` comments attached to symbols via `doc_comment` column (cleaned: `*` prefixes stripped, tags preserved)
- **JSDoc visibility**: A line-leading `@public` / `@private` / `@internal` / `@alpha` / `@beta` tag is parsed once at extract time and stored in the `symbols.visibility` column — `WHERE visibility = 'beta'` becomes a structured query instead of a `LIKE '%@beta%'` regex. Backticked references inside prose (`@public` mentioned in a paragraph) intentionally don't match — the regex anchors on line-start. Helper: `extractVisibility(doc)` exported from `parser.ts`
- **Enum members**: String and numeric values for each member, stored as JSON in the `members` column (e.g. `[{"name":"Active","value":"active"}]`)
- **Const values**: Literal values (`string`, `number`, `boolean`, `null`, `as const`, simple template literals) stored in the `value` column
- **Type members**: Properties and method signatures of interfaces and object-literal type aliases (also the object literals of an intersection), with their doc comments, stored in the `type_members` table
- **Call graph**: Module- and function-scoped call edges stored in the `calls` table, one row per call. Captures `obj.method()`, `this.method()` and calls on a result such as `get().then()`
- **Symbol nesting**: `parent_name` column tracks scope (nested functions → parent function, class members → class name)
- **Imports**: All `import` statements with specifiers, source paths, and type-only flags
- **Exports**: Named exports, default exports, re-exports
- **Components**: React components detected via PascalCase name + (JSX return **or** hook usage). A PascalCase function in a JSX-parsed file (`.tsx`/`.jsx`, or `.js`/`.mjs`/`.cjs` using JSX) that neither returns JSX nor calls hooks is indexed only as a symbol, not a component. Extracts props type and hooks used
- **Markers**: `TODO`, `FIXME`, `HACK`, `NOTE` comments with line numbers
- **Clone tokens** (opt-in): a second `Visitor` pass over the same AST emits the normalised token stream for clone detection — see [`clone_token_streams`](#clone_token_streams--normalised-token-streams-opt-in-strict-without-rowid) and **`src/extractors/clone-tokens.ts`**

### CSS — `css-parser.ts` (`lightningcss`)

Uses the Rust-based `lightningcss` via NAPI bindings with a visitor pattern to traverse the CSS AST. Extracts:

- **Custom properties**: `--variable-name: value` declarations, including scope (`:root`, `@theme`, or selector)
- **Tailwind v4 `@theme` blocks**: Registered as a custom at-rule (`customAtRules: { theme: { body: "declaration-list" } }`) so variables inside `@theme { }` are captured with scope `@theme`
- **Class names**: Extracted from selectors via `extractClassNames`. Flags `.module.css` files
- **Keyframes**: `@keyframes` animation names
- **Imports**: `@import` source paths, with the 1-based rule line — from the Lightning CSS AST when the rule parsed, else from the raw-source match. Never `0`, so SARIF / annotations / codeclimate can place a banned stylesheet import.
- **Markers**: Same `TODO`/`FIXME` extraction as other file types

Falls back to regex extraction if `lightningcss` parsing fails.

**Sass / Less / SCSS (not supported yet):** those languages are not parsed by Lightning CSS. A future option is an **opt-in** pipeline (compile to CSS, then index like `.css`) or a dedicated adapter; tracked in [roadmap.md § Backlog](./roadmap.md#backlog).

### Import resolution — `resolver.ts` (`oxc-resolver`)

Uses the Rust-based `oxc-resolver` to resolve import specifiers to absolute file paths. Configured with:

- `tsconfig: "auto"`, so each file uses the aliases of its own tsconfig, or `tsconfig.configFile` when the config sets `tsconfigPath`
- `extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"]`
- `mainFields: ["module", "main"]`

Only resolves to files within the indexed set (skips `node_modules` dependencies). Produces the `dependencies` table entries.

**Nearest tsconfig.** oxc-resolver takes the nearest `tsconfig.json` that includes the file, itself or through `references`, else one further up. Two gaps are closed by `createTsconfigReader` (`tsconfig.ts`): a file no tsconfig includes (a test, a script, JavaScript without `allowJs`) gets the `paths` and `baseUrl` of the nearest one, and a tsconfig that extends or references a missing file, which stops oxc-resolver for everything below it, still gives its own aliases. The same reader lists the files for the resolver fingerprint, tells an unresolved alias from an external package, and maps imports of deleted files.

**Custom conditions.** `customConditions` of the tsconfig that a file belongs to join `node` and `import` / `require` for its package imports; the order in `exports` decides. The file belongs to the nearest tsconfig that includes it, itself or through `references`, else to one further up, and to the nearest when none includes it (`conditionsFor`; `filePattern` follows TypeScript's rules for `include` and `exclude`). With `tsconfigPath`, that one tsconfig counts for every file and its `references` are ignored, as for `paths`. When a condition names a file that isn't there, the import is resolved without the custom conditions. An index update looks for the packages that hold an added or deleted file in `node_modules` too, because that is where they are linked.

**Declaration files.** An import that none of the options above answers is tried once more for `.d.ts`, `.d.mts` and `.d.cts` files only (`./x`, `./x.js`, `./folder`, `paths`), and that lookup leaves out `node_modules`, so packages from npm stay external. An index update otherwise resolves without `node_modules`; when it finds a declaration, it asks the full resolver, because a package there goes first. TypeScript would take `x.d.ts` before `x.js` and before `x/index.ts`; here the file that runs stays the target, because there is one `resolved_path` per import. An own package that names a hand-written declaration leads to it, but there it never counts as the source (`ownImportLacksSourceEdge`), so [package fallback](./glossary.md#package-fallback-package_fallback) still applies.

**Own packages.** An import of another package of the workspace by name resolves as if the workspace were installed, whether it is or not (`createOwnPackages` in `own-packages.ts`, used by the resolver, the coverage counts and package fallback). The members are the folders that `workspaces` or `pnpm-workspace.yaml` names, in the nearest folder above the file that has a member with that name. The package stays external when another copy of it is installed, when a member or the workspace root asks for a version that the member doesn't have (`version-range.ts`), or when two members share the name. The resolver fingerprint lists the installed packages with the name of an own package (`installedOwnPackages`), so a copy that comes or goes rebuilds the index; links to the members change nothing and are left out. Only projects with a workspace look for them. A package with `exports` also finds itself by name.

Where the manifest names a build, `own-source.ts` looks for the source, also when the build exists: first the file that `outDir` or `declarationDir` with `rootDir` (or `composite`) of the package's tsconfig files leads to, then the file with the same path under `src/`, or next to `dist/`, `build/` or `out/`. A TypeScript file goes before a JavaScript file. The code that runs decides when a tsconfig gives its source; otherwise the types have to lead to the same file, or are the only ones with a source. If two files are left, or the types point to a build file without a source, the import keeps the build, or counts as unresolved when there is none.

**CSS `@import`.** A stylesheet's imports use none of the options above. The file name is taken literally (`./a` never finds `a.css` or `a.ts`), and `a.css` or `theme/a.css` without `./` is relative to the importing file. Names without a `.css` file (`tailwindcss`), scoped names, root paths (`/a.css`) and URLs stay unresolved. As in scripts, a query or hash stays part of `resolved_path` (`src/a.css?inline`), so that import counts as `not_indexed` and has no `dependencies` row.

**Coverage.** `computeResolutionCoverage` joins `imports.resolved_path` to `files.path` because the resolver records the path before checking the indexed set. The snapshot is persisted to `meta.resolution_coverage` after indexing, printed in the CLI summary (ending with one line: `Indexed <files> in <duration> · <size> database · <percent>% of local imports resolved`; quiet runs suppress progress logs, including the summary), and returned in `context.resolution_coverage` and `index_freshness.resolution_coverage`. Readers recompute snapshots that predate the `not_indexed` fields from the existing index rows. See [Resolution coverage](glossary.md#resolution-coverage--resolution_coverage) for the categories and warning threshold.

### Generic text files

Files without a specialized parser (`.md`, `.mdc`, `.mdx`, `.json`, `.yaml`, `.sh`, `.txt`) get:

- Basic `files` table entry (path, size, line count, language, hash)
- Marker extraction (`TODO`/`FIXME`/`HACK`/`NOTE`) via regex

## Incremental Updates

Full index runs apply the configured include globs and excluded directory names. In a Git worktree, those matches must also be tracked by Git or be untracked files accepted by `git ls-files --exclude-standard`. Outside a worktree, including when indexing an audit archive, discovery uses the configured patterns alone.

**Spelling.** `files.path` and every edge use the spelling on disk. On a disk that ignores case, Git keeps the old spelling after a rename that only changes case, and an import, the watcher or a user can write yet another one; Git also lists accents composed where the disk may store them decomposed. `createDiskSpelling` (`disk-spelling.ts`) maps all of these to the name on disk, and is absent on a case-sensitive disk, where another spelling is another file. It reads folders, so the change check only asks it about paths the index does not know and about folders that changed since `meta.files_listed_at`, the start of the last whole run.

The indexer uses git to detect changes since the last indexed commit:

1. **Stores `last_indexed_commit`** (HEAD SHA) in the `meta` table after each run
2. On next run, `readGitTree` (`git-tree.ts`) takes one snapshot with three Git commands: HEAD, the tracked files, and one `git status` with untracked and ignored entries. The change check and the resolver fingerprint both read it, so by default nothing walks the tree again. `git diff --name-status <last_commit>..HEAD` runs only when HEAD moved. An `include` pattern that is more than a file extension needs one more `git ls-files` and a walk. If Git refuses one of the options (older than 2.16) or warns that it could not read something, two commands every version knows and a walk for `package.json` and `tsconfig.json` files give the same answer, more slowly. Every query pays for this check, so keep it cheap: a test counts the Git commands
3. Filters changed files to those with a known extension **or** already present in the `files` table (so custom-extension files indexed during `--full` are re-indexed on subsequent incremental runs). Git ignore rules exclude untracked candidates and remove previously indexed files that have become ignored.
4. Only re-indexes changed files (SHA-256 content comparison), using DB-sourced `indexedPaths` for import resolution (skips full `collectFiles()` glob scan)
5. Deleting a file cascades to rows owned by that file. The indexer also clears incoming import targets and removes incoming dependency edges. Checks each indexed path for existence, including untracked files that disappear without a Git diff or status entry. Deleting from `files` cascades to related tables. Full-text rows are removed explicitly.
6. Falls back to full rebuild if commit history is incompatible (e.g. force push, branch switch)

When an incremental or targeted pass adds or removes files, the indexer retries unresolved local imports in unchanged files. On additions it also checks whether a newly indexed file takes precedence over an existing target, and on removals whether imports of an own package that lost a file now lead elsewhere. These lookups support relative paths, tsconfig aliases, own packages, and package-local imports while skipping the `node_modules` search. The indexer updates import targets and replaces affected dependency edges in the same transaction as the file changes, then includes affected importers in the binding refresh.

**What an edit costs.** The importers of an edited file are resolved again only as far as they can see the change ([#638](https://github.com/stainless-code/codemap/issues/638)). `planReplacement` (`src/application/file-surface.ts`) compares the old rows of the file with the new ones, without their places: its exports, and everything declared at module level, in namespaces, classes and interfaces. Function bodies don't count, nor does a name that nothing exported leads to.

- The file keeps its row in `files`, and each declaration that stayed the same keeps its `symbols.id` (`clearFileData`, `replaceSymbols`). Rows of other files that point there stay valid. A new row never gets the id of a deleted one.
- Files that import a changed name, also through re-exports or with a whole module, get new bindings, base classes and call targets (`filesImportingNames`).
- When a member, a type or a base class changed, the calls of all importers are resolved again, and those that `call_sources` names.
- Import cycles, re-export chains, package entries and the resolution coverage are computed for the whole project, but only when an import or export changed, or files came or went.

With `synthesis.heuristicCalls` on, every edit counts as visible, because those edges are matched by name across files. `update-equals-rebuild.test.ts` compares an updated index with a rebuilt one in all tables, after every single edit of a small workspace and after random ones.

Product-shape constraint: [No split-brain incremental index](./roadmap.md#floors-v1-product-shape).

## Scoped indexing

A recipe that declares an anchor (`anchor: file` / `symbol`) can be answered
without a full index. When the run has no usable index — none at the configured
path, one missing the planner tables, or one predating a planner column — the
prepared-query path (`src/application/query-freshness.ts`) asks the planner
(`src/application/query-planner.ts`, the engine behind `--print-plan`) for the
file set the run reads, then indexes exactly those files as one `mode: "files"`
increment (`runScopedIndexFiles` in `src/application/run-index.ts`). Nothing
else is indexed; the rest of the tree stays absent from `files`. There is no
second closure algorithm: the plan the preview prints is the plan the scoped run
applies.

File-anchored plans (`affected`, `plan_scope: importers`) walk the reverse
dependency closure on disk when no index exists. The planner scans the include
set's import specifiers once, then repeats the importer prefilter
(`isImportCandidate` → `oxc-resolver` confirmation) hop by hop, capped by the
recipe's depth param. Repeating is what follows barrel files: a barrel imports
the anchor, and the next hop resolves the barrel's own specifiers. `--print-plan`
shows the same closure without writing anything.

The plan holds only what followed imports reach. The files that `codemap affected`
adds through whole packages stay out of it: in a monorepo that can be most of the
repository, and indexing it took 190 s in n8n where parsing the imports takes a
few seconds.

Symbol-anchored plans are scoped for the bundled recipes whose rows each come
from parsing one file, matched by `<name column> = ?`: `find-references`,
`find-call-sites`, `find-import-sites`
(without `module`), and `find-jsx-usages` (`MENTIONS_ONLY_RECIPES` in
`src/application/query-recipes.ts`). Nothing in another file can change such a
row, so the files that contain the name as a whole word are the complete plan,
with no import hop. Character escapes (`t\u0061rget`) are read as the character
they stand for. Everything else indexes fully:

- `find-symbol-references` and `migrate-deprecated` read bindings, which follow
  imports. A file that imports an aliased re-export, or an `export *` barrel on
  the way, never contains the name.
- `find-export-sites`, and `find-import-sites` with `module`, follow
  re-exports the same way.
- `type-ancestors` and `type-descendants` walk a graph.
- A project recipe has its own SQL, also when it reuses a bundled id.
- `default` (`import x from "…"` is stored under that name without spelling it)
  and names that are not plain identifiers.
- A name that more than 200 files and more than a quarter of the repo mention:
  a full index takes about as long and answers later runs too.

A later symbol run on the partial index also checks every other file the index
holds, so a file that dropped the name, or is gone, loses its old rows. When the
index holds a file that still exists but is no longer included, the run indexes
fully.

An anchor deleted from disk before the first index has no `dependencies` edge to
walk, and the resolver, which reads the filesystem, cannot confirm its importers.
Those anchors still seed the importer walk: a relative specifier is compared with
the deleted path and its import forms (extensionless, extension-swapped, a
directory's `index.*`), so the run plans — and indexes — the files that name it.
`.` and `..` specifiers count as relative (`import "."` from `src/lib` names
`src/lib/index`), while a specifier that normalizes outside the root is still
ignored. The deleted path itself is a read path, never a planned file.

A **partial** index is never a planning source for a graph walk, with automatic
indexing on or off: its `dependencies` rows describe the files earlier scoped
runs covered, so a closure read from it under-covers every other anchor. The
planner discards it like a stale index and plans from the disk instead.

Coverage is recorded, never implied:

- **Storage.** `meta.index_coverage` is `partial` (or `full`), with
  `index_coverage_anchors`, `index_coverage_files`, and
  `index_coverage_include_set` holding what the scoped plans covered. All four
  keys are written in one transaction. A scoped run on an index with no marker
  writes `partial` (claiming no files yet) _before_ its first row, so an
  interrupted run cannot leave an index whose absent marker reads as complete.
  A scoped run then unions its anchors and files into an existing partial index
  instead of redoing it, and intersects the retained claims with the paths that
  still have `files` rows: a file that became unreadable — or failed to parse —
  lost its rows in that write and is never left claimed as covered. It also
  re-indexes the files the index still records as importing the plan but the
  disk plan left out, so an importer that dropped the import does not keep its
  stale edge. The recorded files are the ones the increment actually wrote. A
  plain `codemap --files` run applies the same partial bookkeeping when it
  starts from no index or extends a partial one; on an existing full index it
  stays full.
- **Results.** `index_freshness.coverage` carries
  `{coverage: "full" | "partial", indexed_files, include_set_files, anchors}` on
  every transport, including a run with automatic indexing off that the partial
  index already covers. `indexed_files` is the size of the recorded covered set,
  not the row count of `files` — a scoped run over an index that already holds
  rows must not report rows it does not claim to cover. The CLI prints
  `Auto-indexed (scoped) N file(s) in Xms.` and
  `Index coverage: partial — N of M files indexed (scoped to …)` on stderr, so
  the JSON row arrays (`affected --json`, `query --json`) keep their shape.
- **Promotion.** A scoped run the indexer promotes to a full rebuild — a schema
  change, an fts5 toggle flip, or a moved extraction fingerprint — keeps full
  coverage and its commit stamp, and reports `auto_indexed.mode: "full"`; only a
  real `mode: "files"` increment records partial coverage and drops the stamp.
  Scoped runs persist the extraction fingerprint like every other run, so an
  index a scoped run created still notices a moved resolver input and promotes
  instead of hash-skipping the edges that input resolved.
- **Whole-repo recipes.** A `global` anchor — or any plan the planner cannot
  scope — bypasses the scoped path. The ordinary auto-index sees the absent
  `last_indexed_commit`, rebuilds fully, and clears the partial marker. With
  automatic indexing off (`--no-auto-index` or `autoIndex: false`) nothing may be
  indexed, so the run refuses with an error naming the uncovered files and
  `codemap --full`. A scoped run whose plan files the partial index already
  covers is still answered, and still reports its coverage.
- **Trigger.** Scoped indexing runs only when the index cannot answer the run:
  no usable index, or an existing partial one (extend it). The trigger is decided
  from the index's coverage marker _before_ any plan is built, so a full index —
  fresh or stale — never pays for a plan it would throw away; it keeps the
  ordinary incremental refresh. `autoIndex: false` and `--no-auto-index` turn
  automatic indexing off entirely, the scoped increment included.
- **Lookups.** `show`, `snippet`, `impact`, `trace`, `explore`, `node`,
  `context`, and `file` / `symbols` with their `codemap://` resources read
  through `readFreshLookup` (`query-freshness.ts`), on the CLI, MCP and HTTP.
  Without a watcher it is `readPreparedQuery`, so they refresh like `query`.
  With a running watcher they skip the check for changes, which takes seconds on
  a repository with 100,000 files, and wait for the changes the watcher has seen:
  those a backend still holds back until the file is written completely
  (`holdsChange`, at most 1 s) and those it queued. A change the system has not
  reported yet, usually for some 10 ms, is missed. With automatic indexing off
  they answer from the index as it is and run the same check only to say that it
  is outdated (`checkIndexFreshness`): on stderr, or as
  `index_freshness.warning`. `show` and `snippet` by exact name have a scope
  (`exactLookupScope`), so without a full index they index only the files that
  mention the name. `query` still checks when a watcher runs: churn changes with
  a commit, which a watcher doesn't see.
- **Whole-index readers.** One guard, `withCompleteIndex` in
  `src/application/index-guard.ts`, stands between a partial index and every
  reader that answers over the whole tree: `gate` (`evaluateGate` →
  `executeQuery`), `show` / `snippet`, `trace` / `explore` / `node`, `audit`
  (including `--no-index` and the watcher path), `context`, `validate`,
  `impact`, the `file` / `symbols` CLI twins of the `codemap://files/{path}` and
  `codemap://symbols/{name}` resources, and `affected` outside its scoped path —
  on the CLI, MCP and HTTP alike. It reads
  the coverage marker and then either runs the ordinary full-index path first
  (automatic indexing on, serialized in the queue under `<state-dir>/index.lock`)
  or refuses with the `codemap --full` hint (automatic indexing off, or a caller
  that forbade writes such as `audit --no-index`). Lookups come here only with a
  watcher or with automatic indexing off; otherwise the refresh covers it. An index of another schema
  version, one whose first full run never finished (no `index_coverage` in
  `meta`), and an absent one are treated the same way. `codemap://schema` /
  `codemap schema` accept a partial index, but not those. It fails closed: only an
  absent index with automatic indexing off reads as "nothing to check" (the
  caller's own path handles it), while an index that exists but whose coverage cannot be read — a lock the
  read-only handle's retries outlived, or a damaged file — is refused with the
  database path and the cause, never treated as complete. Readers carry no
  partial-index logic of their own, and the indexer / ingest paths never pass
  through the guard, so a partial index cannot block the write that completes
  it. The one bypass is `{ allowPartial: true }`, set only by `scoped-index.ts`
  for a run whose plan it just planned and wrote. MCP and HTTP carry a refusal
  as a 400 (a `PartialIndexError`), not a 500.
- **Serialization.** The scoped plan, its write, and the read that follows it
  run in one in-process queue slot under one `<state-dir>/index.lock` hold — the
  same serialization the ordinary path uses — so a queued rebuild cannot
  interleave with the read. An async read is awaited inside that hold, so the
  slot and the lock outlive it.
- **Churn.** A scoped run never fills `file_churn`, because that walks the whole
  Git history. A partial index therefore counts as having no churn: a recipe
  whose SQL names the table is never scoped, so it builds the full index, or is
  refused when nothing may be indexed. Every other churn reader is a
  whole-index reader and goes through the guard above. The run that completes
  the index fills the table once, imported rows from `file_churn_ingest`
  included. `codemap ingest-churn` on a partial index accepts rows for project
  files that are not indexed yet.
- **Ephemeral runs.** `query --ephemeral` applies the same plan to the in-memory
  database (`runScopedEphemeralInOperation` in `src/application/ephemeral.ts`).
  The handle is opened, read, and closed inside one queued operation, so a
  partial in-memory index never serves another query. A run the planner cannot
  scope, or one that finds a handle already open, uses the full in-memory index,
  and the CLI says so before it builds one.

## File Artifacts

Running the indexer produces up to three files under **`<state-dir>/`** (default `.codemap/`), reconciled by the self-managed **`<state-dir>/.gitignore`** on boot — not in the project root. An ephemeral run (`codemap query --ephemeral`) produces none of them: it indexes into memory and writes nothing under `<state-dir>/` — see [§ Ephemeral runs](#ephemeral-runs).

### `.codemap/index.db`

The main SQLite database file. Contains all tables and indexes. This is the persistent data store that survives between runs. Typically 2-5 MB for this project.

### `.codemap/index.db-wal` (Write-Ahead Log)

Created automatically because the database uses `PRAGMA journal_mode = WAL`. Instead of writing changes directly to the main `.db` file, SQLite appends them to this WAL file first. This enables:

- **Concurrent readers during writes** — readers see a consistent snapshot while the indexer writes
- **Crash safety** — if the process dies mid-write, the WAL is replayed on next open
- **Better write performance** — sequential appends to WAL are faster than random writes to the B-tree

The WAL gets **checkpointed** (merged back into `.codemap/index.db`) periodically by SQLite or when the last connection closes cleanly. After a clean close, this file may be empty (0 bytes) or absent.

### `.codemap/index.db-shm` (Shared Memory)

A memory-mapped index into the WAL file. Allows multiple processes to coordinate concurrent read access to the WAL without locking the main database file. Contains a hash table mapping page numbers to WAL frame locations.

This file is **always present when the WAL file exists** and is cleaned up when the last connection closes. It's typically small (32 KB).

### Why these files exist

All three are consequences of WAL mode (`PRAGMA journal_mode = WAL` in `db.ts`). WAL mode is chosen over the default rollback journal because:

1. Readers never block writers and writers never block readers
2. Better performance for the write-heavy indexing workload (bulk inserts in a transaction)
3. `PRAGMA synchronous = NORMAL` is safe with WAL (vs `FULL` required with rollback journal)

**You can safely ignore `-wal` and `-shm` files.** They are transient SQLite plumbing, not your data. Never delete them while the database is open — SQLite needs them for consistency. They are cleaned up automatically on clean connection close.

## Full Rebuild Optimizations

The full rebuild (`--full`) applies several optimizations that are not safe for incremental updates but dramatically speed up cold builds:

### Worker thread parallelism

File I/O and parsing dominate full rebuild time. The indexer spawns N worker threads (capped at CPU count, min 2, max 6; override **`CODEMAP_PARSE_WORKERS`**, max 32) via `parse-worker.ts`. Each worker receives a chunk of file paths, reads files from disk, and runs the appropriate parser (oxc-parser, lightningcss, or regex). Per-file parse budget: **`CODEMAP_PARSE_TIMEOUT_MS`** when set, else 10s + ~1ms per 50KB file size capped at 30s (`parse-timeout.ts`); multi-file worker messages cap the sum at 120s. `worker-pool.ts` clears the parse timeout when the worker responds (or on `dispose`) so the process does not wait on orphaned timers after indexing finishes. Workers recycle after **`CODEMAP_WORKER_RECYCLE_EVERY`** files (default 250) to limit memory growth. Timeouts and other per-file failures append to `<state-dir>/errors.log` without aborting the run. Stylesheets are parsed in child processes instead (`css-process.ts`, one per recycle batch, up to the worker count at a time), because a panic or native stack overflow in `lightningcss` aborts its whole process and cannot be caught. A child sends each result before it starts the next file, so the file that crashed it, or ran past its own time limit, is known at once: it gets a `parse_errors` row, only its markers are read, and a new child goes on with the rest. Children end with codemap. If a child can't start at all, its stylesheets are parsed in the main process, where a crash still ends the run. A run without changed stylesheets starts no child process. Workers return structured `ParsedFile` results to the main thread, which handles import resolution and database inserts serially.

### Batches

A full rebuild parses and inserts 1,000 files at a time (`REBUILD_BATCH_FILES` in `index-engine.ts`), in path order, so that a very large repository fits into Node's default heap. The workers parse the next batch while the main thread inserts the current one, so at most two batches are in memory; the workers stay alive between batches. The later phases (index creation, bindings, churn, …) run once, after the last batch.

Edges are written before all files have been read. If a file can't be read, `dropEdgesToMissingFiles` removes the dependency rows and re-export targets that point at it after the last batch, and the run prints one warning for all of them.

With `--performance`, `parse_ms` is the time the main thread waited for parsed files. Parsing that runs during an insert is part of `insert_ms`.

### Deferred index creation

During full rebuild, `createTables(db)` runs DDL without indexes. All data is inserted into unindexed tables, then `createIndexes(db)` builds all B-trees in a single sorted pass. This avoids the overhead of updating indexes on every INSERT — bulk index creation is O(N log N) once vs O(N × log N) incrementally.

### PRAGMA tuning during rebuild

Two PRAGMAs are temporarily relaxed for the rebuild transaction:

| PRAGMA         | Rebuild value | Normal value | Why                                                          |
| -------------- | ------------- | ------------ | ------------------------------------------------------------ |
| `synchronous`  | `OFF`         | `NORMAL`     | Skips fsync entirely — safe because a crash just means rerun |
| `foreign_keys` | `OFF`         | `ON`         | Skips FK constraint checks on every INSERT                   |

Both are restored to normal values after the rebuild completes.

### One transaction

Everything from `dropAll()` to the final `meta` writes is one transaction (`beginIndexRebuild` / `endIndexRebuild` in `run-index.ts`). Other connections read the previous complete index until the commit, and a failed or killed run changes nothing. Until then the new index sits in the WAL file on disk, not in memory, so a rebuild needs free disk space of about the size of the index.

An incremental or targeted run that writes files is one transaction too (`beginIndexUpdate`), from the first deleted row to the final `meta` writes. If it fails or is killed, the previous index and its commit stamp stay, and the next run updates the same files again.

Inner `db.transaction()` calls join this transaction instead of opening savepoints (`beginJoinedTransaction` in `sqlite-db.ts`): with an open savepoint, SQLite's in-memory savepoint journal makes every statement slower than the one before when the rebuild reuses pages of an existing index. The in-memory index of an ephemeral run has no other readers and uses no transaction.

### Generic `batchInsert` helper

All bulk insert functions use a shared `batchInsert<T>()` helper that:

- **Pre-computes placeholder strings** — `batchSizeForTuple()` picks row count per tuple width (cap **`MAX_ROWS_PER_BATCH = 5000`**); the rest of a table goes in statements of at most 64 rows or a power of two (`statementRows`), because every prepared statement stays cached until the run ends
- **Eliminates `.slice()` allocations** — iterates with index bounds (`i` to `end`) instead of copying array segments per batch
- **Uses indexed `for (let j)` loops** — avoids per-batch iterator protocol overhead

Multi-row `INSERT ... VALUES (...),(...),(...)` batches reduce per-statement overhead (parse, plan, execute cycle) significantly.

### Sorted inserts

Files are inserted in path order, within a batch and from one batch to the next. This improves B-tree page locality — sequential keys land on the same pages, reducing page splits and improving cache hit rates during the subsequent index creation pass.

### Skip per-file deletes

During full rebuild the tables are empty (just created), so the per-file `deleteFileData()` call is skipped entirely — no `DELETE` per file before insert.

## Supported File Types

| Extension(s)                  | Language | Parser         | What's extracted                                     |
| ----------------------------- | -------- | -------------- | ---------------------------------------------------- |
| `.ts`, `.tsx`, `.mts`, `.cts` | ts/tsx   | `oxc-parser`   | Symbols, imports, exports, components, deps, markers |
| `.js`, `.jsx`, `.mjs`, `.cjs` | js/jsx   | `oxc-parser`   | Same as TS (parser handles JS fine)                  |
| `.css`                        | css      | `lightningcss` | Variables, classes, keyframes, imports, markers      |
| `.md`                         | md       | regex          | Markers only                                         |
| `.mdx`                        | mdx      | regex          | Markers only                                         |
| `.mdc`                        | mdc      | regex          | Markers only                                         |
| `.json`                       | json     | regex          | Markers only                                         |
| `.yml`, `.yaml`               | yaml     | regex          | Markers only                                         |
| `.sh`                         | sh       | regex          | Markers only                                         |
| `.txt`                        | txt      | regex          | Markers only                                         |

CommonJS files get import edges from static `require("<string>")` calls (the `commonjs-require` extractor); non-literal `require(expr)` is skipped because the target cannot be resolved statically.

### Parse diagnostics

The `parse_errors` table stores `file_path`, `line`, `column`, and `message`. Positions are one-based; zero means the parser threw without a source position. The foreign key to `files(path)` uses `ON DELETE CASCADE`, so incremental replacement clears old diagnostics. Recovered syntax errors preserve any extracted rows. Indexing reports diagnostics through the existing error log and prints an end-of-run warning with the affected file count and up to five paths. Context and transport freshness expose `index_freshness.parse_error_files`, a count of distinct indexed files with diagnostics.

The table is additive and uses `CREATE TABLE IF NOT EXISTS`; it does not change `SCHEMA_VERSION`. Existing unchanged files acquire diagnostics when next parsed or after a full rebuild.

## Schema Versioning

The `meta` table stores `schema_version`. The canonical version is `SCHEMA_VERSION` in `db.ts` (exported). `createSchema()` persists `String(SCHEMA_VERSION)` after building tables and indexes; index runs call that schema bootstrap before indexing.

**When to bump.** Only when a change FORCES a rebuild — i.e. an existing `.codemap/index.db` from the previous version would be incorrect or incompatible with the new code (a new or dropped column on an existing table, type change, breaking constraint shift, table rename), or the same files now give other rows (v42: imports of declaration files, v43: `customConditions`). Purely additive tables / columns / indexes that land via `CREATE … IF NOT EXISTS` on next boot DON'T need a bump — that's the `query_baselines` / `coverage` / `recipe_recency` precedent (each landed without a bump and existing DBs picked them up automatically). Bumping triggers `dropAll()` and a full reindex; doing it for additive changes burns ~85ms (per `benchmark.md`) for zero migration benefit. See also [`.agents/lessons.md`](../.agents/lessons.md) "changesets bump policy (pre-v1)" — a `SCHEMA_VERSION` bump always rides with a `minor` changeset; additive tables ride patch.

When `SCHEMA_VERSION` changes, the indexer auto-detects the mismatch and triggers a full rebuild — no manual intervention needed.

**Additive tables (clone detection).** `clone_token_streams`, `clone_groups` and `clone_instances` are created with `CREATE TABLE IF NOT EXISTS`, so they need no `SCHEMA_VERSION` bump: an older index gains empty tables on the next `createSchema()` and fills them on the next run with `clones.enabled` (the toggle check in `run-index.ts` upgrades that run to a full rebuild).

**Columns added to an unreleased version.** No bump and no rebuild check: no released version wrote such an index. Rebuild an index from a development build by hand with `codemap --full`.

### Boundary verification — `recipe_recency` write path

Re-runnable kit, lifted from the engine module so the docstring stays slim. Only `application/tool-handlers.ts` + `cli/cmd-query.ts` + `cli/cmd-affected.ts` (+ the test file) may import the write-path symbols (`tryRecordRecipeRun` / `recordRecipeRun`):

```bash
bun src/index.ts query --json "
  SELECT DISTINCT file_path FROM imports
  WHERE source LIKE '%application/recipe-recency%'
    -- Quoted-name match (specifiers is JSON) — explicit so a future
    -- symbol like 'recordRecipeRunner' wouldn't false-positive.
    AND (specifiers LIKE '%\"recordRecipeRun\"%'
         OR specifiers LIKE '%\"tryRecordRecipeRun\"%')
    AND file_path NOT IN ('src/application/tool-handlers.ts',
                          'src/cli/cmd-query.ts',
                          'src/cli/cmd-affected.ts',
                          'src/application/recipe-recency.test.ts')
"
```

Expected: `[]`. Non-empty = a new write site appeared without a docs update — escalate per [`audit-pr-architecture` skill](../.agents/skills/audit-pr-architecture/SKILL.md). Read-path imports (`enrichWithRecency` / `loadRecipeRecency`) are unrestricted by design.

### Boundary verification — apply write path

`apply-engine.ts` exports a write-only verb; only `application/apply-run.ts` (+ `apply-engine.test.ts`) may import `applyDiffPayload` for execution. Transports use `apply-run.ts`. Re-runnable kit:

```bash
bun src/index.ts query --json "
  SELECT DISTINCT file_path FROM imports
  WHERE source LIKE '%application/apply-engine%'
    AND (specifiers LIKE '%\"applyDiffPayload\"%')
    AND file_path NOT IN ('src/application/apply-engine.ts',
                          'src/application/apply-run.ts',
                          'src/application/apply-engine.test.ts')
"
```

Expected: `[]`. Non-empty = a new caller appeared without a docs update — escalate per [`audit-pr-architecture` skill](../.agents/skills/audit-pr-architecture/SKILL.md).

### Boundary verification — `agents-template-path` leaf

`agents-template-path.ts` is the leaf bundled-template resolver; only init + live-fetch surfaces may import it (tests included). Re-runnable kit:

```bash
bun src/index.ts query --json "
  SELECT DISTINCT file_path FROM imports
  WHERE source LIKE '%agents-template-path%'
    AND (specifiers LIKE '%\"resolveAgentsTemplateDir\"%')
    AND file_path NOT IN ('src/agents-init.ts',
                          'src/application/agent-content.ts',
                          'src/application/query-recipes.ts',
                          'src/agents-init.test.ts')
"
```

Expected: `[]`. **`application/` must not import `agents-init`** for template resolution:

```bash
bun src/index.ts query --json "
  SELECT DISTINCT file_path, source FROM imports
  WHERE file_path LIKE 'src/application/%'
    AND source LIKE '%agents-init%'
"
```

Expected: `[]`.

## SQLite Performance Configuration

### `bun:sqlite` API

All DDL and PRAGMA statements use `Database.run()`. The `sqlite-db.ts` wrapper abstracts both Bun (`bun:sqlite`) and Node (`better-sqlite3`). On Bun, `Database.query()` caches compiled statements internally. On Node, the wrapper maintains a `Map<string, Statement>` cache so repeated `run()` and `query()` calls with the same SQL reuse a single prepared statement. Read queries use the wrapper's `.query().all()` or `.get()`. Bulk inserts use the generic `batchInsert<T>()` helper with dynamic multi-row batches via `batchSizeForTuple()`, pre-computed placeholders, and zero-copy index-bounds iteration.

### PRAGMAs (set on every `openDb()`)

| PRAGMA                | Value       | Why                                                                      |
| --------------------- | ----------- | ------------------------------------------------------------------------ |
| `journal_mode`        | `WAL`       | Concurrent reads during writes, crash safety, faster bulk inserts        |
| `synchronous`         | `NORMAL`    | Safe with WAL, avoids costly fsync on every transaction                  |
| `foreign_keys`        | `ON`        | Enforces `ON DELETE CASCADE` for data integrity                          |
| `case_sensitive_like` | `ON`        | Lets LIKE prefix queries use B-tree indexes (paths are case-sensitive)   |
| `temp_store`          | `MEMORY`    | Keeps temp B-trees (DISTINCT, ORDER BY) in RAM instead of disk           |
| `mmap_size`           | `268435456` | 256 MB memory-mapped I/O — fewer copies vs reading through the VFS alone |
| `cache_size`          | `-16384`    | 16 MB page cache (default ~2 MB), keeps working set in memory            |

### SQLite concurrency

The index lock serializes Codemap indexers. WAL lets read-only queries continue against a committed snapshot while an indexer writes. Each connection sets a 100 ms `busy_timeout` before the other PRAGMAs so the timeout also applies during connection setup.

Codemap retries transient busy errors on standalone statements and when acquiring the write lock with `BEGIN IMMEDIATE`. It tries up to three times after the initial failure, with jittered delays of 20–39, 40–79, and 80–159 ms. Retries stop before replaying a transaction body or a batch that may have partially executed. Set `NODE_DEBUG=codemap-sqlite` to log each retry to stderr.

### On close (`closeDb()`)

| PRAGMA           | Value | Why                                                                |
| ---------------- | ----- | ------------------------------------------------------------------ |
| `analysis_limit` | `400` | Caps rows sampled by `optimize` to keep it fast                    |
| `optimize`       | —     | Gathers query planner statistics (`sqlite_stat1`) for better plans |

Read-only query paths (`printQueryResult`, `queryRows`) call `closeDb` with `{ readonly: true }`, which skips both PRAGMAs to avoid write contention under concurrent `codemap query` processes.

### WITHOUT ROWID tables

Tables with a TEXT PRIMARY KEY and no auto-increment benefit from `WITHOUT ROWID` — the data is stored directly in the primary key B-tree instead of a separate rowid B-tree, eliminating a lookup indirection:

- `dependencies` (composite PK: `from_path, to_path`)
- `scopes`, `bindings`, `re_export_chains`, `coverage`, `recipe_recency`, `boundary_rules`, `banned_import_rules`, `banned_call_rules`
- `meta` (PK: `key`)

### STRICT tables

All base tables use `STRICT` mode (`source_fts` is a virtual table and exempt), which enforces column types at insert time — an INTEGER column rejects TEXT values and vice versa. Catches data corruption bugs immediately rather than silently coercing types. Combined with `WITHOUT ROWID` on applicable tables: `STRICT, WITHOUT ROWID`.

### Which indexes exist

Indexes are more than half of a large database, and building them takes a large part of a full index. So a new index on a big table needs a user: a query of the CLI, the servers, an update or a recipe, or a cascade. An index whose columns another index or the primary key already starts with is left out; a test in `src/db.test.ts` checks that. On vscode, 17 indexes without such a use were 1.4 GB (22 % of the database).

Without them, own SQL that filters or groups by these columns scans the table or another index: `references.kind`, `calls.caller_scope`, `scopes.owner_symbol_name`, `import_specifiers.source`, `async_calls.awaited_callee_name`, `function_params.name`.

### Partial indexes

Subset indexes for the most common AI agent query patterns — smaller B-trees that only index rows matching a WHERE filter:

| Index                  | Filter                | Purpose                                 |
| ---------------------- | --------------------- | --------------------------------------- |
| `idx_symbols_exported` | `WHERE is_exported=1` | "What does this module export?" queries |

### Covering indexes

A covering index includes all columns needed by a query, so SQLite never touches the main table — it reads everything from the index B-tree alone. The query plan shows `USING COVERING INDEX` instead of a table lookup.

Key covering indexes:

| Index                       | Columns                                                                                        | Covers                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `idx_symbols_name_covering` | `name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility` | Symbol lookup by name, `findSymbolsByName` included |
| `idx_imports_source`        | `source, file_path`                                                                            | "Who imports X?" queries                            |
| `idx_imports_resolved`      | `resolved_path, file_path`                                                                     | Resolved path lookups                               |
| `idx_exports_name`          | `name, file_path, kind, is_default`                                                            | Export lookup by name                               |
| `idx_components_name`       | `name, file_path, props_type, hooks_used`                                                      | Component search by name                            |
| `idx_components_file`       | `file_path, name`                                                                              | Components in a directory                           |
| `idx_dependencies_to`       | `to_path, from_path`                                                                           | Reverse dependency lookups                          |
| `idx_markers_kind`          | `kind, file_path, line_number, content`                                                        | Marker listing by kind                              |
| `idx_css_variables_name`    | `name, value, scope, file_path`                                                                | CSS token lookup by name                            |
| `idx_css_classes_name`      | `name, file_path, is_module`                                                                   | CSS class lookup                                    |
| `idx_css_keyframes_name`    | `name, file_path`                                                                              | Keyframe lookup                                     |
