# Roadmap

Forward-looking plans only — **not** a mirror of `src/`. **Doc index:** [README.md](./README.md). **Design / ship:** [architecture.md](./architecture.md), [packaging.md](./packaging.md). **Shipped features** (adapters, fixtures, `codemap agents install` — [agents.md](./agents.md)) live in `src/` and linked docs — not enumerated here.

---

## Next

- **More languages, built in** — codemap becomes one Rust program, then Python comes first. Plan: [`plans/rust.md`](./plans/rust.md).
- **After version 1: bring your own facts** — load a table about files or symbols (owners, errors in production, feature flags) and join it with SQL, as `ingest-coverage` does for coverage. A command first, and no code of others runs. Effort: M.
- **After version 1: what if** — ask `impact`, `affected` or a recipe about text that isn't written yet, on a copy of the index. **First a probe:** in [our trial](../scripts/agent-eval/change-trial.md) a list of affected places helped agents no more than a plain question, so it has to show that asking before the edit is different. Effort: M.
- **Agent tooling** — evaluate [TanStack Intent](https://tanstack.com/intent/latest/docs/overview) for versioned skills in `node_modules` (optional; **`codemap agents install`** remains the default).

---

## Strategy

**Position: Codemap shows what a change touches, before and after you make it, in any codebase.**

| When              | The question                               | What answers it today                              |
| ----------------- | ------------------------------------------ | -------------------------------------------------- |
| Before the change | How does this work, and who depends on it? | `explore`, `impact`, `trace`, `search`             |
| During the change | Did this edit break something?             | `changes`, `affected`, run by hand or by the agent |
| After the change  | What did it add, remove or make worse?     | `changes`, gates, the GitHub Action                |

- Every answer says what is certain, what is possible and what is unknown.
- **Codemap doesn't check an agent's edits by itself.** In [a trial with 171 sessions](../scripts/agent-eval/change-trial.md) its list of affected places helped no more than the question "does everything still work with your change?". Most of what agents forgot was a second copy of the same knowledge, and nothing in the index links those.
- SQL is the engine and stays open to everyone ([Moat A](#moats-load-bearing)). It isn't the headline.
- "Any codebase" is the aim. Public pages name only the languages that work today ([docs-voice](../.agents/skills/docs-voice/SKILL.md)).

| Layer         | Role                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| **Core**      | Schema, incremental indexing, git invalidation, `dependencies`, CLI, `query`                                    |
| **Languages** | Built in. Nothing to install or register, and each one [states its level](./plans/rust.md#levels-of-a-language) |
| **Packs**     | Text only: recipes, gates, entry files and patterns for a framework. Plan: [`plans/packs.md`](./plans/packs.md) |

---

## Non-goals (v1)

The [tenets](../apps/docs/content/concepts/tenets.mdx) (`/concepts/tenets`) are the source for what Codemap promises its users; this section says what follows for the product and doesn't repeat them. Codemap stays a structural-index primitive that other tools can consume. Two layers below: **Moats** are load-bearing — eroding either turns codemap into yet-another-tool-in-the-cohort instead of the predicate-shaped specialist. **Floors** are real shape constraints but not differentiators; soft v1 product-shape preferences. Consumer-facing framing of when to reach for codemap vs alternatives lives in [`why-codemap.md § When to reach for something else`](./why-codemap.md#when-to-reach-for-something-else).

### Moats (load-bearing)

Every PR reviewer defends these. The reviewer tests embedded below are the canonical filters for any new verb / column / engine.

- **A. SQL is the API.** See the [tenets](../apps/docs/content/concepts/tenets.mdx). _Rules out:_ ready-made graph commands that hide their query. **Reviewer test for any new verb:** "is this also expressible as `query --recipe <id>`?"
- **B. Extracted structure ≥ verdicts.** Schema breadth is the substrate every recipe layers on. CSS (`css_variables` / `css_classes` / `css_keyframes`), `markers`, `type_members`, `type_heritage`, `calls.caller_scope`, `components.hooks_used`, the substrate-extraction tier (`scopes` / `references` / `bindings` / `function_params` / `runtime_markers` / `test_suites` / `re_export_chains` / `module_cycles` / `file_metrics` / `import_specifiers` / `jsx_elements` / `jsx_attributes` / `async_calls` / `try_catch` / `decorators` / `dynamic_imports`) — these are codemap-specific extractions; their richness directly determines what JOINs are expressible and which agent questions get clean answers. Slimming the schema for theoretical perf / simplicity is a regression unless the column is empirically unread. **Reviewer test for any "drop column X" PR:** "what recipe (bundled or hypothetical) does this kill?"

### Floors (v1 product-shape)

Soft constraints — describe shipped reality. Decided-but-unshipped flips live in [§ Backlog](#backlog), not here.

- **No whole file texts in the index** — `codemap search` and the table `hits` read the files as they are now. A stored copy costs space, gets old, and keeps passwords that the files no longer have.
- **No LSP engine** — no rename / go-to-definition / hover types. Read-side LSP-adjacent primitives (`show` / `impact`) ship as CLI / MCP / HTTP verbs (see [Commands and options](../apps/docs/content/reference/cli.mdx)). LSP **diagnostic-push** server (recipes-as-`Diagnostic[]`) is a separate roadmap item tracked at [`plans/lsp-diagnostic-push.md`](./plans/lsp-diagnostic-push.md).
- **No opinionated rule engine / fix engine / severity levels** — verdict-shaped lints (`knip`, `jscpd`, `eslint`) are a different product class. Predicate-as-API recipes (`exported-functions-without-callers`, `exports-by-coverage`, `visibility-tags`, `find-barrel-files`, `deprecated-symbols`, …) are in scope and shipping; they're upstream of [Moat A](#moats-load-bearing). **Suppression comments** ship as opt-in substrate (`// codemap-ignore-{next-line,file} <recipe-id>` → `suppressions` table; recipes JOIN to honor) — no severity, no suppression-by-default, no universal-honor; consumer-chosen, not policy.
- **No renderer runtime** — skyline / ASCII art / animated diagrams; the index emits structured rows. Shape-only output formatters (`--format mermaid` shipped; `--format sarif` / `annotations` for CI; D2 / Graphviz on demand) are in scope.
- **No daemon for one-shot CLI** — sub-100ms cold-start floor preserved for `query` / `show` / etc.; they spawn no watcher. The inherently long-running modes default-ON since 2026-05: `mcp` / `serve` boot the chokidar watcher in-process so every tool reads a live index. Pass `--no-watch` or set `CODEMAP_WATCH=0` to opt out for ephemeral / fire-and-forget invocations. Standalone `codemap watch` decouples the watcher from a transport.
- **No LLM in the box** — no model, no embeddings, no semantic search over symbol names, no guessing what somebody wants beyond the thin keyword classifier in `codemap context --for "<intent>"`. The agent host owns meaning, we supply structure. Ranking is fine under three conditions: fixed rules, the same rows for the same index and question, and each row says why it is there.
- **No feature for a single editor** — the command line, MCP, HTTP and the GitHub Action run the same recipes.
- **No opinionated autofix engine** — codemap does not decide fixes like ESLint / codemod tools do. The shipped `codemap apply` path is a substrate-shaped executor: recipes or agents provide explicit diff rows, and codemap validates / applies those rows with confirmation gates.
- **No reading of a framework's settings** — a framework gets a built-in entry rule only when all three are true: it loads files by their folder, without an import; it is widely used, or a real project reported it; and a few folder names are enough. A folder with another name goes into `entryFiles`, which works for any framework.
- **No runtime tracing** — production beacons / live execution telemetry are a different product class (live process data, not static analysis). Post-mortem coverage ingestion (`codemap ingest-coverage` reading Istanbul / LCOV / V8 protocol dumps from `NODE_V8_COVERAGE=...`) is the static-side adjacent capability — local-only, no SaaS aggregation.
- **No JS execution at index time** — config files via `import()` is the only exception; recipe SQL is parsed but never `eval`'d. Rules that projects share must respect this too: globs in static config, no code of a package. _Safety floor — protects supply-chain attack surface._
- **No telemetry upload** — what may use the network is listed in [Does my code leave my machine?](../apps/docs/content/start/your-code.mdx). Local recipe-recency tracking is opt-out and stays in `.codemap/index.db`. _Floor exists to resist accumulation pressure._
- **No remote-repo cloning** — `codemap github.com/x/y` (clone-and-index a remote URL) is demoware, not a real workflow; the user's local checkout is always the source of truth. Indexing another tree is `--root <path>` / `CODEMAP_ROOT`, never a network fetch. _Rejected in PR #23._
- **No split-brain incremental index** — incremental / `--files` paths must update every table recipes and MCP tools query (core graph, heritage, bindings, …) for changed files in the **same pass**. Never ship lazy secondary surfaces where symbol lookup is fresh but another recipe path is stale. Incremental perf work belongs in [§ Performance and structure (trigger-gated)](#performance-and-structure-trigger-gated), not deferred consistency.

---

## Backlog

### Agent & indexing ops

Prioritized agent & indexing ops queue (2026-05). Reference: [agents.md](./agents.md), [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness). Shipped milestones: [agents.md § Shipped agent & indexing milestones](./agents.md#shipped-agent--indexing-milestones).

**P2 — strategic (trigger-gated where noted)**

- [ ] **An answer to a plain question** (trigger-gated) — rank functions by fixed rules, then give their code and how they call each other. In [our trial](../scripts/agent-eval/understand-trial.md#result-29-december-2026) agents found as much without it, and Haiku stopped searching too early with it. **Trigger:** a kind of question that agents get wrong without a tool. The rules have to be readable as SQL over the index and the table `hits` ([Moat A](#moats-load-bearing)). Effort: M.
- [ ] **Places that know the same thing** — code that isn't called or imported from the changed code, and still has to change with it: a second pattern for the same format, a limit that is written down twice. It was behind most of what agents forgot in the trial above. Trigger: an idea for fixed rules that finds at least half of those places, tried on [its tasks](../scripts/agent-eval/change-trial.json), without more than ten others beside them. Effort: L.
- [ ] **Framework route extraction** — Express / React Router / NestJS `http_routes` substrate. Plan: [`plans/framework-route-extraction.md`](./plans/framework-route-extraction.md). Effort: L.
- [ ] **Clients for other languages** (trigger-gated) — a thin library that starts the program and talks to it, for JavaScript and Python first, generated from the types of the answers ([R.15](./plans/rust.md#decisions)). It never does more than the commands. **Trigger:** someone outside shows a script that `--json` makes awkward. Effort: M.
- [ ] **Cross-project MCP root** — optional `root` on tools + DB cache. Plan: [`plans/cross-project-mcp-root.md`](./plans/cross-project-mcp-root.md). Effort: M.

### Agent session & warm-path economics

Long-running MCP / HTTP sessions dominate agent workflows; one-shot CLI keeps the sub-100ms cold-start floor ([§ Floors — No daemon for one-shot CLI](./roadmap.md#floors-v1-product-shape)). Items here apply to **`mcp` / `serve` / `watch` only** unless noted.

- [ ] **MCP shared daemon per project** — one watcher + one SQLite writer per indexed root; Unix socket / named pipe so concurrent agent sessions share a live index instead of each spawning watchers and contending on WAL. Complements the read-only connection pool below but is a separate write-side + lifecycle concern. Effort: L.

### Distribution & evaluation depth

- [ ] **Scripted dual-agent harness** — task JSON + golden expected answers; spawn MCP-on / MCP-off LLM agents on the same structural tasks; score tool count + answer diff against index ground truth. Extends `scripts/agent-eval/` (dev-only; not npm). Complements probe/live/log arms in [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness). Effort: M.
- [ ] **Agent eval: quality × tokens × wall** — extend [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) with scored task rubrics (file/function/snippet correctness) on named public corpora, reported alongside structural tool cost. Complements **Falsifiable benchmark CI** below; same external fixture policy (public repos only). Effort: M.

---

### Core substrate & platform

- [ ] **Codemap in Rust** — one program without Node, so that codemap can read any codebase: built-in languages with a stated level, less time and memory. Users get the TypeScript version until both give the same answers. Stop or go on after the second stage. Plan: [`plans/rust.md`](./plans/rust.md). Effort: XXL.
- [ ] **Substrate extraction (tiers 7–8, 13)** — CSS rule depth, project settings, ORM/SQL tracking, and other AST surfaces discarded at parse time. Plan: [`plans/substrate-extraction.md`](./plans/substrate-extraction.md). Effort: XL (sequential tracer bullets).
- [ ] **Packs** — recipes, gates, entry files and patterns for a framework that more than one project can use. Text only, no code that runs. Plan: [`plans/packs.md`](./plans/packs.md). Effort: M.
- [ ] **LSP diagnostic-push + VSCode extension** — recipes-as-`Diagnostic[]` server + paired extension; explicitly **not** a go-to-def / references shim (`tsserver` covers those). Plan: [`plans/lsp-diagnostic-push.md`](./plans/lsp-diagnostic-push.md). Effort: XL.
- [ ] **`organize-imports` diff-shape recipe** — deterministic single-file import sort/group; `imports.line_number` + `source` substrate sufficient. Review-first (`auto_fixable: false`). Effort: S.
- [ ] **`codemap-to-tsmorph` Path B adapter** — separate package experiment: `query_recipe` discovery → `ts-morph` / `jscodeshift` transforms for AST-shape edits codemap's substring executor defers (see [architecture § Rejected apply-path alternatives](./architecture.md#apply--input-modes-transport-and-policy)). Not an in-tree AST writer (Path A rejected). Effort: M.
- [ ] **Apply write-safety hardening** — compare each file's hash again right before the write, and `fsync` the temporary file before the rename. Plan: [`plans/apply-write-safety.md`](./plans/apply-write-safety.md).
- [ ] **`history` table** (deferred — revisit-triggered) — temporal queries: "when did symbol X get `@deprecated`?", "coverage trend over last 50 commits", "files that became dead this week". `changes --base <ref>` and `introduced` gates cover the most-common temporal question (PR-scoped diff) without schema growth, so the table earns its place only when bigger questions emerge. Two shapes (per-commit snapshots ~N × DB size; append-only event log heavier CTE walks); both pay an N-reindexes backfill cost (~30s per reindex). **Revisit triggers:** two consumers ship `jq`-based "counts over time" workflows, OR `query_baselines` evolution becomes a recurring agent need.
- [ ] **GitHub Marketplace Action — listing** ([#321](https://github.com/stainless-code/codemap/issues/321)) — a try from another repository, then the entry on the Marketplace, by hand once. The Action and its tag `v0` are in place. Plan: [`plans/github-marketplace-action.md`](./plans/github-marketplace-action.md). Effort: S.
- [ ] **Falsifiable benchmark CI on named external fixtures** — structural-cost A/B (indexed queries vs `find` + `grep` + `Read`-loop discovery) on zod, fastify, vue-core, next.js. Numbers land in [`docs/benchmark.md`](./benchmark.md); headline figures surface in `MARKETPLACE.md` only after external runs land. Harness: [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) + external fixture extension; pair with **Agent eval: quality × tokens × wall** for scored completion metrics. **Partial:** manual [`.github/workflows/agent-eval-external.yml`](../.github/workflows/agent-eval-external.yml) for in-repo fixture paths (not zod/fastify/nightly). Effort: M. **Self-index regression guardrail shipped** (#96): replaced by [the check for time and memory](./benchmark.md#the-check-for-time-and-memory) on every pull request and every week (#551).
- [ ] **In-repo test bench scale (optional)** — if `fixtures/minimal` outgrows one corpus: add committed `fixtures/bench/` or rename `minimal`→`bench`. Harness map: [`testing-coverage.md`](./testing-coverage.md), [`fixtures/README.md`](../fixtures/README.md).

### Performance and structure (trigger-gated)

- [ ] **Performance deferrals** — each ships when its trigger fires. The scaling work for large repositories is tracked in [#543](https://github.com/stainless-code/codemap/issues/543), including the parse cache ([#548](https://github.com/stainless-code/codemap/issues/548)) and smaller worker results ([#549](https://github.com/stainless-code/codemap/issues/549)).
  - **`extractMarkers` lineMap reuse on TS/JS** — if marker extraction becomes hot on trees with more than 10k files (~1ms on this repo).
  - **Group-by bucketizer cache per root** — when a `mcp` / `serve` user reports slow repeated `query --group-by owner|package`.
  - **Sync git subprocess collapse** — if git-subprocess time becomes measurable in incremental wall.
  - **Persistent read-only connection pool** — when `mcp` / `serve` on 10k+ file trees reports contention. Long-running transports only, not the one-shot CLI.
  - **CI dependency install / `package-manager-detector` vendoring** — after timing the existing CI install steps confirms meaningful savings.
- [ ] **Repo-structure conversion (codemap itself: flat → monorepo)** — tracked decision, not a backlog item to ship. Default bias: stay flat until a trigger fires (packages of our own ship separately, OR a user needs engines that the public API doesn't offer, OR a second product emerges). Options and triggers: [`plans/lsp-diagnostic-push.md § Repo-structure tradeoffs`](./plans/lsp-diagnostic-push.md#repo-structure-tradeoffs-canonical-home-for-the-monorepo-vs-flat-decision). Don't convert preemptively.
- [ ] **Monorepo / workspace awareness** — discover workspaces from `pnpm-workspace.yaml` / `package.json` and index per-workspace dependency graphs (separate from the codemap-itself repo-structure decision above; this is about indexing user repos)
- [ ] **Cross-agent handoff artifact** — _speculative_; layered prefix/delta JSON written on session-stop, read on session-start. Complementary to indexing rather than core to it; revisit if user demand emerges
- [ ] **Config loader** — two candidates: (a) [c12](https://unjs.io/packages/c12) — battle-tested (Nuxt/Nitro), adds extends, env overrides, RC files, watching; still executes config via `jiti`. (b) AST-based extraction with `oxc-parser` — faster, no side effects, safer in untrusted repos; can't handle async/dynamic configs, needs `import()` fallback. Current: native `import()` in `config.ts`
- [ ] Optional **GitHub Actions** `workflow_dispatch` — run the golden queries against a **public** corpus only (never private app code). Distinct from the shipped [agent-eval external workflow](../.github/workflows/agent-eval-external.yml) (in-repo fixtures only).
- [ ] **Sass / Less / SCSS:** [Lightning CSS](https://lightningcss.dev/) is CSS-only; preprocessors need a compile step before CSS parsing — see [architecture.md § CSS](./architecture.md#css--css-parserts-lightningcss)
- [ ] **[UnJS](https://unjs.io) adoption** — candidates: [`citty`](https://unjs.io/packages/citty) (CLI builder), [`pathe`](https://unjs.io/packages/pathe) (cross-platform paths), [`consola`](https://unjs.io/packages/consola) (structured logging), [`pkg-types`](https://unjs.io/packages/pkg-types) (typed `package.json`/`tsconfig.json`), [`c12`](https://unjs.io/packages/c12) (config loader — see config loader item above)
