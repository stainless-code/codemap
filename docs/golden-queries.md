# Golden queries — design & policy

**Purpose:** Regression-test **Codemap internals** by comparing **`codemap query`** output to **checked-in expectations** (or subset matchers) on fixed corpora — **not** an LLM-in-the-loop eval. **Latency / tokens vs scanning:** [benchmark.md](./benchmark.md).

**Operational docs:** [CONTRIBUTING § Golden queries](../.github/CONTRIBUTING.md) · [benchmark § Fixtures](./benchmark.md#fixtures) · [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) (agent-eval harness — probe + live — reuses scenarios via `goldenId`) · Runner: [scripts/query-golden.ts](../scripts/query-golden.ts) · Setup: [scripts/query-golden/run-setup.ts](../scripts/query-golden/run-setup.ts) · Schema: [scripts/query-golden/schema.ts](../scripts/query-golden/schema.ts)

---

## Goals

| Goal                      | How scenarios help                               |
| ------------------------- | ------------------------------------------------ |
| **Catch regressions**     | Parser or schema drift → JSON diff vs golden     |
| **Encode good answers**   | Human-reviewed rows for representative queries   |
| **Stress realistic size** | Optional second corpus beyond `fixtures/minimal` |
| **Stay deterministic**    | Assertions on **query output**, not model prose  |

## Non-goals

- **Chat / SSE / auth** harnesses — out of scope here
- **Proving agents follow rules** — measure in the IDE or another project

---

## How this fits other tooling

| Piece                     | Role                                                                         |
| ------------------------- | ---------------------------------------------------------------------------- |
| `fixtures/minimal/`       | Tier **A** corpus; stable for CI                                             |
| `scripts/agent-eval/`     | Tier **A** agent-eval harness (`test:agent-eval`; reuses golden `goldenId`)  |
| `bun run measure`         | Time and memory, not row equality                                            |
| `bun run known-answers`   | Answers about public projects that don't come from codemap, before a release |
| `bun test`                | Unit tests for parsers, CLI, DB                                              |
| `CODEMAP_ROOT` / `--root` | Index **any** tree; Tier **B** uses env + optional gitignore                 |

---

## No proprietary app code in this repo

We **do not** commit another product’s source tree, paths, business strings, or golden JSON **derived from** a private app (or any repo we do not own and license for redistribution).

| Safe to commit here                        | Not committed here                   |
| ------------------------------------------ | ------------------------------------ |
| **`fixtures/minimal/`** (trees we control) | Clones of private apps               |
| **Generic SQL** / **`--recipe`** ids       | App-specific path literals in assets |
| **Goldens** from **our** fixtures only     | Snapshots keyed to proprietary names |
| **Abstract `prompt` text** (intent labels) | Verbatim customer prompts            |

**Tier B:** Point `CODEMAP_ROOT` at a **local** clone; goldens for that tree stay **gitignored** (or private automation) — see [.gitignore](../.gitignore). For agent-eval on external fixtures, see [benchmark § Agent eval harness](./benchmark.md#agent-eval-harness) and [`.github/workflows/agent-eval-external.yml`](../.github/workflows/agent-eval-external.yml).

---

## Tier model

| Tier                       | Corpus                                   | When                       | Purpose                                                                                                                                                          |
| -------------------------- | ---------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (in-repo test bench)** | `fixtures/minimal` + `fixtures/golden/`  | Every PR / `bun run check` | **Canonical** for Codemap development — see [fixtures/README.md](../fixtures/README.md)                                                                          |
| **B (consumer-only)**      | Local path via `CODEMAP_*`               | Private app validation     | Goldens **gitignored** — not required to develop Codemap                                                                                                         |
| **Bench growth**           | `fixtures/minimal` + `CAPABILITIES.json` | Shipped (Phases 1–3)       | [testing-coverage.md](./testing-coverage.md), [fixtures/README.md](../fixtures/README.md); optional scale: [roadmap.md](./roadmap.md) (in-repo test bench scale) |

---

## Scenario shape (implemented)

Scenarios live in **`fixtures/golden/scenarios.json`** (Tier A) or optional **`scenarios.external.json`** / **example** (Tier B). The file may be a **bare array** of scenarios (legacy) or an object `{ "setup": [...], "scenarios": [...] }`. Optional top-level **`setup`** runs once after index, before scenarios — today **`ingest-coverage`**, **`clear-coverage`**, and **`seed-file-churn`** (see [run-setup.ts](../scripts/query-golden/run-setup.ts)); missing coverage files are skipped with a warning. Per-scenario **`preSetup`** runs after global setup (global setup restores after the scenario when `preSetup` mutates the index). Each scenario has **`id`**, **`sql` or `recipe`**, optional **`match`** (`exact`, `minRows`, `everyRowContains`, `everyRowFieldEquals`), optional **`budgetMs`**. Goldens: **`fixtures/golden/minimal/*.json`** etc. Refresh: **`bun scripts/query-golden.ts --update`**.

**Prompts** in JSON are **intent labels**, not pasted chat logs — pair with queries whose literals come from **fixture-owned** data (see [fixtures/qa/prompts.external.template.md](../fixtures/qa/prompts.external.template.md) for optional chat QA).

### Evidence columns (high-judgment recipes)

Some bundled recipes add optional **`reason`** (TEXT) and **`evidence_json`** (TEXT, JSON array) columns on each row — factual detection path for agents, not engine verdicts (Moat A — not pass/fail verdicts). Bounded subqueries cap evidence at three hops; list caps append `{"truncated":true}`. `unimported-exports` reasons: `no_direct_import`, `reexport_chain_possible`, `unresolved_import_blind_spot`. Goldens assert these columns when the recipe ships evidence (`rule-violations`, `unimported-exports`).

`unimported-exports` also has one golden for each reason to keep a listed export: `unimported-exports-public-api`, `unimported-exports-stories`, `unimported-exports-export-star-as` (only the module whose `export * as` nobody imports is listed) and `unimported-exports-only-tests` (`count_test_imports=false`). Their code is `fixtures/minimal/packages/kit`.

### Coverage columns (CRAP / enrichment recipes)

`symbols-by-crap-score` adds **`coverage_pct`** and **`crap_score`** on each row, both from ingested coverage: a symbol without measured coverage is not listed.

### Coverage columns (`exported-functions-without-callers`)

`exported-functions-without-callers` rows carry **`coverage_pct`** — the measured value, or null when no coverage was measured for the function — and **`is_entry_file`** for files that something loads without an import. Rows order by coverage evidence: measured 0, then null, then entry files. Goldens: `exported-functions-without-callers` (post-ingest mix) and `exported-functions-without-callers-no-ingest` (`preSetup: clear-coverage`, `everyRowFieldEquals` on `coverage_pct: null`). The entry-file rules stand in the view `framework_entry_files`; `src/application/entry-files.test.ts` tests them and the setting `entryFiles`.

### Notices

[`recipe-notices.ts`](../src/application/recipe-notices.ts) adds what rows can't say. The CLI prints it to stderr, MCP adds an `@codemap/warning` block, HTTP sets `X-Codemap-Warning`.

- **Missing data** ([`missing-data.ts`](../src/application/missing-data.ts)), for recipes and ad-hoc SQL: `clones` is off, no coverage, no churn, no rules of the asked kind in the config. The tables after `FROM` / `JOIN` decide what a query needs; a table that an outer join (`LEFT`, `RIGHT`, `FULL`) can leave out is optional: ad-hoc SQL gets no message then, a recipe gets one but doesn't count as blind. A recipe about exports belongs in `EXPORT_RECIPES`, so that it names files with `module.exports`.
- **Dead-code recipes**: `row_limit` cut the list, imports of own packages or through an alias can't be followed ([`unfollowed-aliases.ts`](../src/application/unfollowed-aliases.ts)), or a sparse checkout lacks code files.
- **`unreached-files`**: one folder has more than half of the rows, and most of its files are listed. The message names `entryFiles`.
- **Copied code** (`clones`, `duplicates`): `group_limit` cut the list. The `group:` block of the recipe names the column.

A gate throws, and `query --ci` exits 1, when the answer is blind (`isBlind`).

### Churn columns (`churn-complexity` recipe)

`churn-complexity` ranks indexed files or symbols by git churn × cyclomatic complexity. File grain (default): **`file_path`**, null **`symbol_name`** / **`symbol_kind`** / **`line_start`**, **`max_complexity`**, **`avg_complexity`**, churn fields, scores. Symbol grain (`by_symbol=true`): **`symbol_name`**, **`symbol_kind`**, **`line_start`**, **`max_complexity`**. Optional **`path_prefix`** scopes to a subtree. Goldens: `churn-complexity`, `churn-complexity-by-symbol`, `churn-complexity-path-prefix` (fixture churn seeded via **`seed-file-churn`**).

### Duplication columns (`duplicates` recipe)

`duplicates` returns one row per function-shaped symbol in a **`body_hash`** collision group: **`name`**, **`kind`**, **`file_path`**, **`line_start`**, **`line_end`**, **`body_hash`**, **`body_line_count`**, **`duplicate_count`** (in-scope group size after `path_prefix` / `min_body_lines` / `include_tests`). Substrate column **`symbols.body_hash`** is populated at index for function-shaped symbols (`function`, `method`, `getter`, `setter`) when `body_line_count >= 2`. Goldens: `duplicates` (includes `src/bench/duplicate-body-{a,b}.ts` pair). False positives possible when unrelated functions share control-flow skeleton or sync vs async/generator bodies match — triage with `show --source`. Recipe caps at **20 groups** (`group_limit`) of 10 places each, most repeated lines first; `group_limit=-1`, which gates use, lists all groups with all places. The golden passes `min_body_lines=2`, because the fixture bodies are shorter than the default of 6.

### Clone columns (`clones` recipe)

`clones` returns one row per **instance** of a token-level clone group: **`group_id`**, **`mode`**, **`token_length`**, **`instance_count`** (in-scope group size after `path_prefix`), **`file_path`**, **`line_start`**, **`line_end`**. Substrate tables **`clone_groups`** / **`clone_instances`** are populated only when **`clones.enabled`** is on (`--with-clones` at index time; `fixtures/minimal` opts in via `.codemap/config.json`) — off by default, empty otherwise. Every instance is a run of at least **`clones.minTokens`** code tokens (default 40) found by a suffix array over the cached token streams, so **spans under the threshold never appear** and the recipe's `min_tokens` param can only narrow further. Goldens: `clones` (includes the `src/bench/clone-block-{a,b}.ts` pair, where `b.ts` holds the same block inside a larger function — a span `duplicates` cannot see — plus `src/bench/clone-under-threshold.ts`, whose short repeats must not surface). Recipe caps at **50 groups** (`group_limit`).

`files-by-duplicated-tokens` ranks files by the same spans, one row per file: **`file_path`**, **`duplicated_tokens`** (distinct code tokens in the union of the file's instance code spans — overlapping spans count once, and for index data detection produces never exceed **`total_tokens`**, the file's total code tokens), **`total_tokens`**, **`clone_count`**, **`group_count`**, **`shared_with_files`**. Goldens: `files-by-duplicated-tokens` (both `clone-block` files share the same duplicated tokens). Recipe keeps **20 files** (`row_limit`).

---

## Status

| Area                          | State                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tier A runner + CI            | **`bun run test:golden`** + **`bun run test:agent-eval`** in `check` (CI Test job runs both; agent-eval reuses golden index when present)                                                                                                                                                                        |
| Tier A scenario coverage      | Scenarios cover core parser/schema surfaces, every bundled recipe (`templates/recipes/*.sql`), and SQL pin-down for substrate tables — see [testing-coverage.md](./testing-coverage.md). Guard: `scripts/query-golden-coverage-matrix.test.mjs`. Inventory: [scenarios.json](../fixtures/golden/scenarios.json). |
| Tier B external + schema      | **`test:golden:external`**, Zod in **`scripts/query-golden/schema.ts`**                                                                                                                                                                                                                                          |
| Subset matchers + budgets     | **`match`**, **`budgetMs`**, **`--strict-budget`**                                                                                                                                                                                                                                                               |
| Optional CI for public corpus | Deferred — [roadmap § Backlog](./roadmap.md#backlog)                                                                                                                                                                                                                                                             |

---

## References

- [benchmark.md](./benchmark.md) — speed methodology, Tier B, fixtures
- [architecture.md](./architecture.md) — schema, parsers
- [roadmap.md](./roadmap.md) — backlog
