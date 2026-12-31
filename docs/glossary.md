# Glossary

Canonical definitions of Codemap terms. Disambiguates pairs that look similar (TS shape vs SQL table, recipe vs query, hub vs barrel) and pins the SQL-table names so cross-references are unambiguous.

When introducing a new domain noun in a PR, add or update its entry here per [README § Rules for Agents (Rule 9)](./README.md#rules-for-agents).

## Sorting

Alphabetical, lowercase. Disambiguation pairs link to each other.

## Conventions

- **TS shape** = a TypeScript interface or type alias.
- **SQLite table** = an actual on-disk table in `.codemap/index.db`.
- **Recipe** = a cataloged SQL recipe loaded by `src/application/recipes-loader.ts` from `templates/recipes/<id>.{sql,md}` (bundled) or `<state-dir>/recipes/<id>.{sql,md}` (project-local; default `.codemap/recipes/`). Exposed via `codemap query --recipe <id>` and the `codemap://recipes` MCP resource. See [§ R recipe](#recipe).
- **Query** = any SQL run against the index (recipe or ad-hoc).

---

## A

### `.agents/`

Repo-level directory holding **rules** (`.agents/rules/<name>.md`) and **skills** (`.agents/skills/<name>/SKILL.md`). Source of truth; IDE-agnostic. Mirrored to `.cursor/rules/` via per-file symlinks per [agents-first-convention](../.agents/rules/agents-first-convention.md).

### adapter

See **language adapter**.

### affected summary (`--with-summary`)

Says whether an `affected` test list is complete: `{tests, max_depth_reached, terminated_by, coverage}`. `terminated_by` is `depth` only when a file past `max_depth` was left unvisited, `unresolved` when an import could not be checked against a deleted file, or a `package.json` above an affected file could not be read, else `exhausted`. `coverage` is the `index_freshness.coverage` shape with `anchors` replaced by `anchor_count`, the same on CLI, MCP and HTTP. CLI: `codemap affected --json --with-summary` prints `{answer, actions?, matches, summary}`. MCP: last block, `@codemap/affected_summary`. HTTP: `X-Codemap-Affected-Summary`. The row array never changes.

### package fallback (`package_fallback`)

What `affected` does where an import of an **own package** (a folder with a named `package.json`) leads to a build without a certain source, to a hand-written declaration, or nowhere: the importing file counts as dependent on the whole package, or on less when the manifest names the source: only on the entry files if all are TypeScript, and for a subpath on the folder of its TypeScript source. A test that only this finds carries `package_fallback`, the import and its file as `specifier (file)`. A test that followed imports reach within `max_depth` is never marked.

### agent rule

A `.agents/rules/<name>.md` file with YAML frontmatter. Distinct from a **skill** (longer, scenario-specific). Distinct from a **bundled recipe** (which is SQL, not Markdown).

### `codemap apply` / apply tool

Substrate-shaped fix executor — reads the rows that a diff-shape recipe gives with `--json` and applies them to disk. Recipe SQL is the synthesis surface; codemap is the executor (Moat-A — verdict-shape "should we fix this?" stays on the recipe author). **Two CLI input modes** (mutually exclusive): (1) **recipe** — `codemap apply <recipe-id> [--params k=v[,k=v]]`; MCP/HTTP `apply` `{recipe, params?, dry_run?, yes?, force?, until_empty?, max_passes?, commit_message?}`. (2) **rows** — `codemap apply --rows -|<file.json>`; MCP/HTTP `apply` `{rows, dry_run?, yes?}`, for hunks that an agent or codemod already has. Without the recipe policy gates below. A malformed row (missing field, non-positive `line_start`, empty `before_pattern`) or an empty array is refused, never skipped; an anchored CLI row `{row, evidence_hash}` must carry `evidence_hash`. For a unified diff, use `git apply`. Shared flags: `--dry-run` (phase-1 only), `--yes` (skip TTY prompt; required for non-TTY writes), `--json`. **Recipe-only flags:** `--force` / MCP `force` (bypass `auto_fixable` + allowlist); `--until-empty` / `until_empty` + `--max-passes` / `max_passes` (fixpoint on recipe `apply` only). **Git commit:** `--commit` / `commit_message`, with a recipe only. **diff-json preview:** each hunk includes `ambiguity_count` (occurrences of `before_pattern` on the line that no row claimed); rows sharing a line collapse into one hunk showing every edit. **Policy (recipe mode only):** recipes with `auto_fixable: false` in `<id>.md` frontmatter reject writes unless `--force` / MCP `force: true`; `apply.autoApplyRecipes` in [user config](./architecture.md#user-config) allowlists recipe ids for non-interactive CLI without `--yes` (MCP/HTTP writes still need `yes: true`). Bundled diff-shape recipe ids: `rename-preview`, `migrate-import-source` (`auto_fixable: true`); `unused-imports`, `migrate-deprecated`, `migrate-jsx-prop` (force-gated unless allowlisted). **`rename-preview` homonyms:** pass `define_in=<symbols.file_path>` to scope the rename to one definition; omit to union all homonyms (use `find-symbol-references` to pick the anchor first). CLI shorthand: `codemap rename <old> <new> [--define-in <file_path>] [--in-file <path>] [--kind <k>]` → `apply rename-preview` (thin alias — same recipe + policy gates). **`--commit` / `commit_message`:** CLI with a recipe or `--rows`; MCP/HTTP on recipe `apply` only (not with `rows`); with `--until-empty`, commit only when `terminated_by` is `empty`. **Phase 1** resolves every row to a column span on its line (`src/line-edits.ts`: the row's `column_start` hint when the line still holds the pattern there, else the leftmost occurrence no earlier row on that line owns), so several rows may address one line and each edits its own occurrence; conflict reasons (`file missing` / `line out of range` / `line content drifted` / `path escapes project root` / `path is a symlink` / `path targets Git metadata` / `file content changed since rows were computed` / `file is not valid UTF-8` / `invalid if_hash` / `invalid column_start` / `duplicate edit on same line` — the last only when a row has no distinct span left, identical or overlapping). A present `column_start` that is not a non-negative integer is refused as `invalid column_start`, never scanned to another occurrence. **Phase 2** (gated on `!dryRun && zero conflicts`) applies each line right-to-left across its claimed columns via sibling temp + `renameSync` per file; **all-or-nothing** across files on conflicts, except for a file that is saved after the first write (no cross-file rollback on crash mid-phase-2). **Q6 gate** — TTY without `--yes` prompts `Proceed? [y/N]`; MCP/HTTP have no prompt path. Result envelope: `{mode, applied, files, conflicts, summary}` (+ optional `passes`, `terminated_by`). Re-apply on stale disk → `line content drifted`; re-index then vacuous zero-row pass (Q7). Engine: `application/apply-engine.ts` (`applyDiffPayload`); orchestration: `application/apply-run.ts`. Full transport matrix: [`architecture.md` § Apply — input modes](./architecture.md#apply--input-modes-transport-and-policy). Boundary kit: [§ Boundary verification — apply write path](./architecture.md#boundary-verification--apply-write-path).

### base index / `--base <ref>`

The index of another commit, for `gate`, `changes` and `query`. The files of the commit that an index reads are written to `<state-dir>/audit-cache/v<schema>.4-<sha>/` without touching the user's Git index or registering a worktree, and a copy of the project's index is updated to them (from nothing when [settings, schema or too many files differ](./architecture.md#an-index-made-from-another-one)). The key is the resolved sha, so `origin/main` and its commit share one entry. At most 5 entries and 500 MiB are kept. Needs a Git repository. Engine: `withBaseIndex` in `application/base-index.ts`. Distinct from a **saved baseline** (`query --save-baseline`), which holds the rows of one query and needs no commit.

### `async_calls` (table)

One row per `AwaitExpression`. Captures `awaited_expression` source text, optional `awaited_callee_name`, and loop/try context flags (`in_loop`, `in_try`) from a visitor context stack. `in_loop` means that a loop of the same function repeats the `await`. Joins `scopes.local_id` via `scope_local_id`. Powers `find-await-in-loop`.

---

## B

### barrel file

In Codemap usage: a file whose exports are entirely re-exports with no local value symbols — surfaced as `files.is_barrel = 1` (post-pass). **`find-barrel-files`** lists barrel files (`is_barrel = 1`); Distinct from **hub** below — barrel measures _exports out_, hub measures _imports in_.

### batch insert

The shared `batchInsert<T>()` helper in `src/db.ts`. Splits inserts into multi-row `INSERT … VALUES (…),(…)` statements sized by `batchSizeForTuple()` (cap **`MAX_ROWS_PER_BATCH = 5000`**), with pre-computed placeholder strings. Used by every `insertX` function.

### `bindings` (table) / bindings resolver

Per-reference resolution to the originating symbol per [R.12]. One row per non-`member`-kind `references` row, with `resolution_kind` in `{same-file, imported, re-exported, global, unresolved}` and a nullable `resolved_symbol_id` joining `symbols(id)`. Resolved in a single in-memory pass (`src/application/bindings-engine.ts`) after files/symbols/imports settle. Full rebuilds resolve all references. Incremental and targeted runs replace the bindings of changed files and of files that import a name whose declaration changed, also through re-exports; for added and deleted files, of all importers. Powers `find-symbol-references`.

### `boundaries` (config) / `boundary_rules` (table)

Architecture-boundary substrate. Users declare `boundaries: [{name, from_glob, to_glob, action?}]` in `.codemap/config.ts`; the resolver fills `action` to `"deny"` when omitted. Every index pass calls `reconcileBoundaryRules` (in `src/db.ts`) which clears `boundary_rules` and re-inserts from the resolved config — config is the single source of truth, the table is a denormalised lookup. The `rule-violations` recipe reports every import that breaks one, with its line and `kind = 'boundary'`; `codemap boundaries` asks for these only. CHECK constraint pins `action ∈ {'deny','allow'}`. v1 only honours `'deny'`; `'allow'` reserves the slot for future whitelist semantics. See [architecture.md § `boundary_rules`](./architecture.md#boundary_rules--architecture-boundary-rules-config-derived-strict-without-rowid).

### `rules` (config) / `rule-violations` (recipe)

Declarative rule packs: user-declared predicates that flag an import of a banned module or a call to a banned callee, optionally scoped to a file glob, each with a stable `name` surfaced on every matching row. Two kinds — `banned-import` and `banned-call`; the recipe also reports [`boundaries`](#boundaries-config--boundary_rules-table) as `boundary`. Rows are predicates (file, line, rule name, kind, matched value), not verdicts. Configured as `rules: [...]` in `.codemap/config.ts`. See [architecture.md § rule packs](./architecture.md#banned_import_rules--banned_call_rules--rule-packs-config-derived-strict-without-rowid) for the tables, reconciliation, and the SQL join.

### `bun:sqlite`

Bun's native SQLite binding. Codemap uses it on Bun; falls back to `better-sqlite3` on Node. Both are wrapped by `src/sqlite-db.ts` so call sites are runtime-agnostic.

### `better-sqlite3`

Synchronous Node.js SQLite binding. The Node-side counterpart to `bun:sqlite`. Allows **one statement per `prepare()`**, unlike `bun:sqlite` which accepts multiple — see [packaging § Node vs Bun](./packaging.md#node-vs-bun).

---

## C

### `calls` (table)

Call expressions and constructor calls, one row per call. `caller_name` is the nearest enclosing function, method or class declaration with a name; a call inside an unnamed callback belongs to it, and a call in the body of a class declaration belongs to the class. A function that an object, a class field or an assignment stores under a fixed name (`{ a() {} }`, `a = () => {}`, `exports.a = function () {}`) has that name ([#592](https://github.com/stainless-code/codemap/issues/592)). A variable or class field that holds a function in a call of `memo`, `forwardRef`, `observer`, `useCallback`, `useEvent`, `useStableCallback`, `debounce` or `throttle` (also as `React.memo`, also nested) gives the function its name. Any other unnamed function in the value of a class field (`paste = wrap(() => …)`) belongs to the field too; elsewhere a function passed to any other call has none ([#520](https://github.com/stainless-code/codemap/issues/520)). Without a name the caller is `<module>`, also inside unnamed functions at module scope. `caller_scope` is a dot-joined path such as `UserService.run`, with `$anon_<localId>` segments for unnamed scopes, `$member_<localId>.name` for functions stored under a member name, and `<module>` only for calls directly at module top level.

`provenance` is `ast` for extracted calls or `NULL` for legacy AST rows. `creates` marks a row that is no call: `caller_name` creates the object that holds the function `callee_name`. `impact`, and `explore` list it (`created_by`, downwards `creates`) and stop there, because who creates the object needn't call `save()`. `trace` goes through it and marks the hop. Named import aliases, direct namespace member calls and calls on an object whose class or interface is known can bind to a symbol while preserving `callee_name` as written. Function values and JSX tags provide reference evidence for dead-code recipes. See [the calls schema and resolver](./architecture.md#calls--function-scoped-call-edges-one-row-per-call-strict).

### `CallRow`

TS shape for one row of the `calls` table. Maps 1:1 to the SQLite columns, including optional **`provenance`** (`'ast'` | `null` | `'creates'`).

### category

The extraction path a file took during parsing. One of `ts`, `css`, or `text`. Stored on `ParsedFile.category`, not on a SQLite table. See `ParsedFile`.

### `.codemap/` / `<state-dir>` / `CODEMAP_STATE_DIR`

The codemap state directory under `<project_root>` — holds `index.db` (+ WAL / SHM), project-local `recipes/`, `config.{ts,js,json}`, and the self-managed `.gitignore` (per plan §D7 + D11). Default name `.codemap/`; override via `--state-dir <path>` CLI or `CODEMAP_STATE_DIR` env (relative paths resolve against `<project_root>`). Resolved at bootstrap, not via the config file (chicken-and-egg). The cache of `--base` is in it too, at `audit-cache/`. Engine: `src/application/state-dir.ts` (`resolveStateDir`).

### `.codemap/index.db` (the index)

The on-disk SQLite database file at `<state-dir>/index.db` (default `<project_root>/.codemap/index.db`). Always accompanied by `index.db-wal` and `index.db-shm` while open (WAL mode). Gitignored by the self-managed `<state-dir>/.gitignore` written by `ensureStateGitignore`.

### `.codemap/.gitignore` (self-managed)

Codemap-managed `.gitignore` inside `<state-dir>/` (blacklist of generated artifacts; tracked sources `recipes/` + `config.*` default to tracked). Reconciled on every codemap boot by `ensureStateGitignore` (`src/application/state-dir.ts`) — read → compare to canonical → write only on drift. **Bumping the canonical body in a future PR IS the migration**: every consumer's project repairs itself on next codemap run. The config next to it belongs to the user: Codemap only reads it, except `codemap gate --init --write`.

### changes (`codemap changes`)

Facts about a **change**: everything between the merge base with `--base <ref>` and the working tree, with uncommitted and untracked files. It compares two indexes, the one of the project and the one of the merge base, both with the current settings (those of the merge base when the current config would have to run), and lists **declarations**: what stands at the top level of a file, and the methods of its classes. A constructor belongs to its class, a local function to the function around it.

- **changed**: other code. Comments and blank lines don't count (`only_comments`).
- **moved**: the same name and kind went from one file to another with at least half of its lines. A file that Git calls renamed is the same file.
- **renamed**: a class with methods that has another name and at least half of its lines, ten or more (`renamed_from`). Its methods keep their own names. A function with another name is removed and added.
- **a class that is new or gone**: one entry with its methods in `methods`, the most complex first. It takes one place of the limit; the counts include the methods.
- **outside the change**: files that don't differ from the merge base. `files_outside_change` counts those that use the declaration, without tests.
- **cognitive complexity**: the highest one of a function in the declaration, which can be a local function or an object method. `now_function` names it. That keeps the position comparable with single functions.
- **possible uses**: places where Codemap can't tell. For a method, calls of that name whose class isn't known. For other declarations, files that hand on the whole module: an `import()` in a callback, or a `z` of `import * as z` that is passed on.
- **nearest test**: the first test file on the walk of `affected` from the declaration's file, for a declaration that no test uses. A test file of the change that reaches the file through imports comes before a nearer one (`in_change`).
- **lost its last use** (`lost_last_use`): an export or file with a use at the merge base and none now, or now only in tests. For an export, a use is a reference outside its declaration or an import that isn't only passed on, also when the code doesn't use it; for a file, an import or re-export of it.
- **added and removed packages** (`declared_packages`): packages whose kinds in a `package.json` differ from the merge base, one entry per package. An import counts for the nearest `package.json` that declares the package or did at the merge base. A changed version doesn't count, and the project's own packages are left out, as in `package-mismatches`.

No verdict: the order is a measured one (files outside the change, then difference in lines), and `unknown` lists what wasn't looked at. MCP / HTTP: `changes`. Markdown by default, `--json` / `format: "json"` for every place of use.

### `codemap context`

CLI subcommand emitting a JSON envelope (`ContextEnvelope`) with project metadata, sample markers, recipe catalog, optional intent via `--for "<intent>"`, and non-compact **`start_here`** shortcuts (index summary, intent-ranked recipe cards, budget-capped hub leaders with export signatures). `--include-snippets` adds optional one-line hub-leader snippets (no-op with `--compact`). `--compact` drops `sample_markers` and `start_here`, emitting minified JSON; default mode pretty-prints with 2-space indent. Whitespace-only `--for` values are rejected.

### `--ci` (CLI flag)

CI-aggregate flag on `codemap query`. Aliases `--format sarif` + `process.exitCode = 1` on findings. Also suppresses the no-locatable-rows stderr warning (CI templates would surface it as red noise; the row-set is the gating signal). Mutually exclusive with `--json` (different format aliases) and with `--format <other>` (contradicts the alias); `--ci --format sarif` redundant but accepted.

### `module_cycles` (table) / circular imports

Strongly-connected components of the import dependency graph computed via Tarjan after the full index pass. Only cyclic files appear (SCC size ≥ 2). `kind` says if the cycle needs a `lazy` or a `type`-only import, `path` is the shortest way back. Powers `circular-imports` recipe.

### `re_export_chains` (table)

Materialised re-export resolution. A star barrel exposes names reachable within 10 hops, excluding `default` and names shadowed by local exports. Explicit re-exports take precedence. A name with distinct terminal bindings is omitted, and multiple paths to one binding produce one row. `truncated = 1` flags walks that could not establish a terminal binding. An `export * as X` ends at the whole module, `to_name = '*'`. Gives `find-export-sites` its `to_file` / `to_name` / `truncated`. An unindexed star target contributes no known names, so an indexed star target can resolve a name that would be ambiguous if both targets were indexed.

### `components` (table)

React components (PascalCase + JSX return or hook usage). A variable that holds the function in a wrapper call such as `memo(…)` or `forwardRef(…)` counts too. PascalCase functions that neither return JSX nor call hooks stay in `symbols` only — never `components`. `hooks_used` is JSON-encoded. See `ComponentRow`.

### `symbols.complexity` / cyclomatic complexity / McCabe

Per-function decision-point count (REAL column on `symbols`). Computed by the parser walker per the McCabe formula: `1 + (decision points)`. Counted nodes: `if`, `while`, `do…while`, `for`, `for…in`, `for…of`, `case X:` (not `default:`), `&&`, `||`, `??`, `?:`, `catch`. Function-shaped symbols only (top-level `function`, named arrow/const, wrapped or not, class and object methods, class fields that hold a function); other symbols get `complexity = NULL`. Joins to `coverage` for `symbols-by-crap-score`. See also [`symbols.cognitive_complexity`](#symbolscognitive_complexity--cognitive-complexity).

### `symbols.cognitive_complexity` / cognitive complexity

Cognitive complexity (INTEGER on `symbols`) for the same function-shaped symbols as cyclomatic `complexity`, by Sonar's rules: `if`, `?:`, `switch`, loops and `catch` add 1 plus the number of these around them; `else if`, `else` and labelled `break` / `continue` add 1; each run of the same `&&` or `||` adds 1; `??` adds nothing. Not applied: a nested function does not add to the outer one (it has its own score), and recursion is not counted. Computed in the same parser walk as McCabe. Recipe: `functions-by-cognitive-complexity` (`min_score` default 15, Sonar rule threshold; `min_nesting` default 0).

### `symbols.body_hash` / structural duplicate bodies

SHA-256 hex of a canonicalized function **body** AST (not raw source). Normalization (v1): every identifier → `$id`; literals → kind only (`Literal:string`, …); absent returns (`null`, `undefined`, `void 0`, bare `return`) → `Literal:nullish`; template literals walked structurally. Populated for function-shaped symbols (`function`, `method`, `getter`, `setter`) when `body_line_count >= 2`; NULL for trivial one-liners and non-functions. Recipe **`duplicates`** groups rows sharing a hash. Distinct from token-level suffix-array / copy-paste clone detectors — catches rename-insensitive structural twins; may false-positive on shared control-flow skeletons (triage with `show --source`).

### `clone_groups` / `clone_instances` / token-level clone detection / `--with-clones`

Opt-in substrate for copy-paste spans. `clone_token_streams` caches each file's **normalised token stream** (identifiers, literals, operators, statement kinds — whitespace, punctuation and comments dropped) keyed by content hash; `clone_groups` holds one row per repeated run and `clone_instances` one row per occurrence (`file_path`, `line_start`/`line_end`, `token_start`, `token_length`). Detection is a **suffix array** + LCP pass over the concatenated streams, split per file by a unique separator, keeping maximal repeats of at least `clones.minTokens` code tokens (default 40; structure markers do not count) — so a block copied _inside_ a larger function still groups. Recipe **`clones`**; ranking files by duplicated code is **`files-by-duplicated-tokens`**. In the Rust version, a list of imports is a group of its own with **`is_imports`** = 1, which the recipes leave out. Toggle: config `clones.enabled` or `--with-clones` (CLI wins, until `clones` changes in the config); default **off**, which means no tokenisation pass and no rows. `meta.clones_enabled` records the state and a change forces a full rebuild. Distinct from **`duplicates`** (`symbols.body_hash`): that hashes whole function bodies and cannot see partial spans; clones compare token runs and can. See [`docs/architecture.md` § Schema](./architecture.md#clone_groups--clone_instances--clone-detection-derived-strict).

### `--format mermaid` / `formatMermaid` / `MERMAID_MAX_EDGES`

Output mode rendering `{from, to, label?, kind?}` rows as a Mermaid `flowchart LR` diagram. Sibling of `--format sarif` / `--format annotations` in `application/output-formatters.ts`. **Bounded-input contract** (50-edge ceiling; `MERMAID_MAX_EDGES`) — unbounded inputs reject with a scope-suggestion error naming the recipe + count + scoping knobs (`LIMIT` / `--via` / `WHERE`). Auto-truncation explicitly out of scope (would be a verdict masquerading as output mode, violating the predicate-as-API moat). Recipes / ad-hoc SQL must alias columns to the `{from, to}` shape (e.g. `SELECT from_path AS "from", to_path AS "to" FROM dependencies LIMIT 50`).

### CRAP score / `symbols-by-crap-score` / `coverage_pct`

Change Risk Anti-Patterns score per published formula: `CC² × (1 - coverage_pct/100)³ + CC` where `CC = symbols.complexity` and `coverage_pct` is the symbol's ingested coverage. Bundled recipe **`symbols-by-crap-score`** ranks symbols at or above `min_crap` (default 30). A symbol without measured coverage has no score and is not listed; load coverage with **`codemap ingest-coverage`**. Params `min_complexity` and `max_coverage` (measured percent) narrow the list.

### `coverage` (table)

Statement coverage ingested from Istanbul JSON, LCOV, or V8 runtime (`NODE_V8_COVERAGE=...` directory via `--runtime`) via `codemap ingest-coverage <path>`. Natural-key PK `(file_path, name, line_start)` — intentionally **not** a FK to `symbols.id` because `symbols` re-creates with fresh AUTOINCREMENT ids on every `--full` reindex; the natural-key approach lets coverage rows survive that churn (`coverage` is also intentionally absent from `dropAll()`, joins the `query_baselines` precedent). Columns: `coverage_pct REAL` (`NULL` when `total_statements = 0` — "untested" and "no testable code" are different signals), `hit_statements`, `total_statements`. Orphan rows (file deleted from project) are cleaned by an explicit `DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)` at the end of every ingest. Three meta keys (`coverage_last_ingested_at` / `_path` / `_format`) record freshness — single ingest at a time, so format is meta-level not per-row.

### `codemap ingest-coverage` / Istanbul JSON / LCOV / V8 runtime / static coverage ingestion

`codemap ingest-coverage <path> [--runtime] [--strip-prefix <folder>] [--json]` reads a coverage artifact and writes statement-level rows into the `coverage` table. MCP/HTTP twin: **`ingest_coverage`** (`{path, runtime?, strip_prefix?}`) — confines `path` (and every `coverage-*.json` under `--runtime`) to the project root, refusing anything else before the read; on every transport, a V8 dump's `file://` `script.url` is confined the same way before it is opened (`skipped.outside_root`). Three formats:

- **Istanbul JSON** (`coverage-final.json`) — emitted natively by `c8`, `nyc`, `vitest --coverage --coverage.reporter=json`, `jest --coverage --coverageReporters=json`. Parser reads `statementMap` + `s` (per-statement hit counts).
- **LCOV** (`lcov.info`) — emitted by `bun test --coverage`, `c8 --reporter=lcov`, every legacy stack. Parser tokenises `SF:` / `DA:<line>,<count>` / `end_of_record` records; ignores `TN:` / `FN:` / `BRDA:` / `LF:` / `LH:` (statement coverage only).
- **V8 runtime** (with `--runtime`) — opt-in directory mode reading `NODE_V8_COVERAGE=...` per-process dumps (`coverage-<pid>-<ts>-<seq>.json`). Each script's byte-offset ranges are converted to per-line hit counts (innermost-wins: smaller ranges override the function-as-a-whole count). Skips non-`file://` URLs (Node internals, `evalmachine.<anonymous>`); merges duplicate-URL scripts across dumps. Useful for "delete cold code with stronger evidence" agent flows. **Local-only — SaaS aggregation explicitly out of scope** (different product class).

Format auto-detected from extension (`.json` → istanbul, `.info` → lcov, directory → probe both, error if ambiguous); `--runtime` opts into V8 directory mode. Each statement counts for the innermost **function or method** that contains its first line; a statement outside every function counts for the file's `<module>` row (`line_start` 0), so a file's rows add up to the report's totals. The statement that creates a function (`const f = () => {}`) counts for the code around it: Istanbul gives its columns, and for LCOV, which has lines only, a function that `FNDA` reports as never called gets no covered lines. Three bundled recipes consume the table at first-class agent surface (no agent ever has to hand-compose the JOIN):

- `exported-functions-without-callers` — exported functions with no found callers and no measured coverage above zero; **`coverage_pct`** is the measured value or null, **`used`**, **`why`** and **`seen_at`** say how sure the row is.
- `files-by-coverage` — files ranked ascending by statement coverage (replaces a deferred `file_coverage` rollup table; aggregates the symbol-level table via index-bounded `GROUP BY`).
- `exports-by-coverage` — exported functions ordered by measured coverage, lowest first (`coverage_pct` null when the report has no row for the function).

Engine: `application/coverage-engine.ts` — pure `upsertCoverageRows({db, projectRoot, rows, format, sourcePath})` core consumed by `ingestIstanbul`, `ingestLcov`, and `ingestV8`. Transport orchestration (path resolution, artifact I/O, V8 directory merge) lives in `application/ingest-coverage-run.ts` (`runIngestCoverageOnDb`), shared by CLI, MCP `ingest_coverage`, and HTTP.

### `content_hash`

Column on the `files` table. Lowercase SHA-256 hex of file bytes computed by `src/hash.ts`. Drives incremental staleness detection (`getChangedFiles`), `stale` in `show --source` and the check before `apply` writes.

### `ContextEnvelope`

TS shape for the JSON emitted by `codemap context`. Stable contract; agents can key off field names. Non-compact payloads include **`start_here`**: inline **`index_summary`**, intent-ranked recipe cards (`tool: "query_recipe"`), and **`hub_leaders`** (budget-capped top fan-in files with exported-symbol signatures; optional **`snippet`** / **`stale`** / **`missing`** when CLI `--include-snippets` or MCP/HTTP `include_snippets: true`). **`start_here.classified_as`** is `"default"` when no user intent was supplied.

### covering index

A SQLite index that includes every column needed by a query, so SQLite reads everything from the index B-tree without touching the main table. The query plan shows `USING COVERING INDEX`. Used heavily for AI agent query patterns — e.g. `idx_symbols_name_covering` for `codemap show` equality lookups. See [architecture § Covering indexes](./architecture.md#covering-indexes).

### `css_classes` (table)

CSS class names from selectors (no leading `.`). `is_module = 1` for `.module.css` files. See `CssClassRow`.

### `css_keyframes` (table)

`@keyframes <name>` declarations. See `CssKeyframeRow`.

### `css_variables` (table)

CSS custom properties (`--token: value`). `scope` is `@theme` (Tailwind v4), or `:root` for every other place. See `CssVariableRow`.

---

## D

### `decorators` (table)

One row per `@decorator` site on classes, methods, properties, accessors or parameters. `target_symbol_id` links to `symbols(id)` post-insert when resolvable. Powers `find-decorator-usage`.

### decision surface / `signal_id` / `evidence_hash`

The verifiable-citation artifact `codemap query --surface <file>` writes (spec [#324](https://github.com/stainless-code/codemap/issues/324)). One JSON document: `version`, `recipe` (`id`, verbatim `sql`, declared `identity`), normalised `params`, the declared `param_order` the SQL's `?` placeholders bound in, the `index` revision, and `rows`. Each row carries a stable `signal_id` (`sig_` + 32 hex of `sha256(recipe key, params, row_key)` — positions, `row_limit` and `group_limit` are excluded, so line shifts and longer lists keep the id), an `evidence_hash` (`sha256` of the row's cited columns plus every referenced file's `content_hash` — an edit or a move changes it), its `row_key`, the row itself, and the files it cites. Written atomically, byte-identical on an unchanged index. Canonical prose: [architecture.md § Decision surface](./architecture.md#decision-surface-signal-ids-and-evidence-hashes).

### DDL

Data Definition Language — the `CREATE TABLE` / `CREATE INDEX` strings in `src/db.ts`. Distinct from **schema** (the conceptual structure) and from **`SCHEMA_VERSION`** (the integer that triggers auto-rebuild on mismatch).

### declared package / mention (`declared_packages`, `package_mentions`)

A **declared package** is an entry of `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies` in a `package.json`. A **mention** is the first place where a script or a config file names it: by its name, by one of its commands (`tsc` of `typescript`), or in the short form that its tool allows (`react` for `eslint-plugin-react`). A mention is **possible** (`is_possible`) when the word stands in a script, but not where a command stands: `add` in `apk add curl`. A **required peer** is a package that another one of the same `package.json` needs beside itself, not marked optional (`required_peers`). An import is not a mention; the view `package_imports` has those. A use counts for the nearest `package.json` above it that declares the package. See [architecture.md § `declared_packages`](./architecture.md#declared_packages--the-packages-that-each-packagejson-declares-strict-without-rowid).

### `dependencies` (table)

Resolved file-to-file edges derived from `imports.resolved_path`, `exports.re_export_resolved_path`, and resolved literal dynamic `import()` rows (`kind = 'dynamic'`). Composite primary key `(from_path, to_path)`; static edges are inserted first and win collisions. Self-edges and unresolved imports are excluded. `STRICT, WITHOUT ROWID`. See `DependencyRow`.

### `DependencyRow`

TS shape for one row of the `dependencies` table.

### `dynamic_imports` (table)

One row per `import()` expression, per `vi.importActual("./x")`, `jest.requireActual("./x")` and the like, per `importOriginal()` in a mock, and per `import("./x")` in a type. `returned_to = 'vi.mock'` marks what a mock loads of its own module. `source_kind` is `literal` / `template` / `expression` / `type` / `pattern` (`import.meta.glob`, `require.context`); `resolved_path` filled when literal and resolvable. Resolved literals also insert a `dependencies` edge with `kind = 'dynamic'`. `in_async_fn` flags dynamic imports inside async functions. Powers `find-dynamic-imports`.

---

## E

### entry file / `entryFiles` (config) / `framework_entry_files` (view)

A file that something loads without an import. Codemap knows some by built-in rules, such as `app/**/page.tsx`; a project names its own with globs in `entryFiles`. The view `framework_entry_files` holds both, with `rule` = `built-in` or `setting`; the dead-code recipes show it as `is_entry_file` and `entry_rule`, and `unreached-files` starts from it. Not a **package entry**: that is a file that a `package.json` names (`package_entries`). See [architecture.md § `entry_file_globs`](./architecture.md#entry_file_globs--entry-files-of-the-project-config-derived-strict-without-rowid).

### existence test

The 4-criterion gate for whether a doc earns its place — see [README § Existence test](./README.md#existence-test-apply-on-every-doc-touching-pr). Forces deletion of stale docs.

### `exports` (table)

Named, default, and re-exports. `kind` is `value` / `type` / `re-export`; `re_export_source` holds the literal module specifier. `re_export_resolved_path` holds the indexed target selected by the configured resolver. Dependency edges, re-export chains, and bindings use this target. `re_export_imported_name` holds the source-side name for a named re-export or local export alias, including the local name of a named default declaration. See `ExportRow`.

### `ExportRow`

TS shape for one row of the `exports` table.

---

## F

### fan-in

Number of edges _into_ a file in the `dependencies` table — `COUNT(*) FROM dependencies WHERE to_path = ?`. Surfaces as the `fan-in` recipe (top files by inbound edges, i.e. **hubs**). **Not a dead-code detector:** N-file packs with sibling imports can all have non-zero fan-in yet be unreachable from a real entry point. The recipe `unreached-files` lists those.

### fan-out

Number of edges _out of_ a file — `COUNT(*) FROM dependencies WHERE from_path = ?`. Surfaces as the `fan-out` recipe.

### `file_churn` (table)

Per-file git churn metrics refreshed on **every index pass** (incremental scoped recompute; idle HEAD cache). Git via `ingestFileChurnFromGit`; without Git, config **`churn.file`** names a JSON file that replaces Git's history. **`weighted_commits`** halves a commit's weight every `churn.halfLifeDays` (default 90), counted in whole days (UTC) back from the day of HEAD's commit, never from the day of the run: the same commit and settings give the same numbers. Rows from `churn.file` are taken as they are. Config: `churn.halfLifeDays`, `churn.since` / `--churn-since`, and `churn.lines` / `--with-churn-lines` for **`lines_added`** and **`lines_removed`** (off by default, then NULL). Column **`churn_trend`**: `accelerating` \| `stable` \| `cooling` when enough history exists. Column **`source`** says where a row comes from: `git` / `config`. Rows are cleared only on a full refresh. Powers **`churn-complexity`** (file or symbol grain, normalized score) — distinct from outcome alias **`most-imported`** → `fan-in`. Empty table → `context` **`churn_hint`** on `start_here`.

### `files` (table)

Header row for every indexed file. `path` is the primary key; all other tables FK to it with `ON DELETE CASCADE`. Flags: `is_barrel` (100% re-exports, no local value symbols) and `has_side_effects` (module-level call/assignment seen at parse time). See `FileRow`.

### `FileRow`

TS shape for one row of the `files` table. Distinct from the `files` SQLite table itself (the table name is lowercase plural; the TS interface is PascalCase singular).

### fixture

Hand-crafted source tree under `fixtures/minimal/` used as the corpus for golden tests. Excluded from oxlint via `ignorePatterns: ["fixtures"]` so auto-fixes never mutate test corpora.

### full rebuild

Index mode that drops every table and rebuilds from scratch — `codemap --full` or `cm.index({ mode: "full" })`. Triggers automatically when `SCHEMA_VERSION` mismatches or when no previous index exists. Runs as one transaction, so readers keep the previous index until it is complete. Optimized via worker threads, deferred index creation, and relaxed PRAGMAs.

---

## G

### gate

A user-configured recipe or read-only SQL query with a maximum allowed count and a level. It counts rows, or [groups of rows](#row-group) when the recipe has them. `codemap gate --init` shows gates to start with (starter gates), and `--write` adds them to `config.json`; none is on by default. It counts all rows, also where the recipe shows only the first ones by default; `warnings` has the messages of `query` for the same recipe or SQL, and says when a limit in the gate's own `params` cuts rows. `codemap gate` builds or refreshes the index like `codemap query`; `--no-auto-index` or config `autoIndex: false` skips the refresh but runs the same refresh check (including uncommitted edits), warns on stderr when the index is stale, and returns the verdict. A missing index under opt-out is refused with `codemap gate: no index …` naming the config key when `autoIndex: false` is the reason; `--list`, an empty gate list, and a scoped gate without `--base` run before any index work. A failed refresh exits `1` with the reason and no verdict. MCP/HTTP/API behave the same; API `gate()` accepts `{ noAutoIndex: true }` and returns `index_freshness` on the JSON envelope only when indexing ran or the index was stale (formatted strings stay plain). An exceeded `error` gate fails CI. With `--base`, the gates, project recipes and all other settings come from the merge base; `changes` in the answer says what the change does to them. Every gate row carries `signal_id` and `evidence_hash`, equal to what `codemap query --surface` gives for the same recipe or SQL, params, and row, so the id in gate output can be checked with `verify` against a surface for that query. The surface has to be made before the cited files change, or hold the gate row's `evidence_hash`. SARIF carries both in `partialFingerprints`; annotations and markdown list each finding's `signal_id`.

### `getMeta` / `setMeta`

Read/write helpers for the `meta` key-value table. Stores `schema_version`, `last_indexed_commit`, `indexed_at`, etc.

### glob

Include patterns (relative to project root) used to find indexable files. Defaults in `DEFAULT_INCLUDE_PATTERNS`. The default patterns ignore the case of the extension (`B.TS`), own patterns are matched as written. Implemented via `tinyglobby` on both Node and Bun (POSIX paths). Pre-2026-05 used `Bun.Glob` on Bun; switched to tinyglobby everywhere when the `collectFiles` refactor needed glob-side `ignore` (which `Bun.Glob` doesn't support) — see [packaging.md § Node vs Bun](./packaging.md#node-vs-bun).

### golden test

A `bun scripts/query-golden.ts` regression that compares a query/recipe's output against a checked-in JSON snapshot. Tier A uses `fixtures/minimal/`; Tier B uses external trees via `CODEMAP_*`. See [golden-queries.md](./golden-queries.md).

### GH annotations

`::notice file=<path>,line=<n>::<message>` — [GitHub Actions workflow command](https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#setting-an-error-message) that surfaces a finding inline on the PR diff without writing a custom Action wrapper. Codemap emits annotations via `codemap query --format annotations` (or `format: "annotations"` on the MCP query tools). One line per locatable row; rows without a location are skipped. Property values + message payload are percent-encoded per [actions/toolkit](https://github.com/actions/toolkit/blob/master/packages/core/src/command.ts) so paths with `:` / `,` and messages with `%` round-trip safely. Default level `notice`; `warning` and `error` overrides supported via the `level` parameter (CLI exposes only the default for v1; per-recipe override comes with the same v1.x frontmatter that grants per-recipe SARIF severity).

---

## H

### hash

SHA-256 hex computed over file bytes via `src/hash.ts`. Same algorithm on Bun and Node — `Bun.hash` is **not** used because it differs across runtimes.

### hub

A file with high **fan-in** — many other files import it. Surfaced by the `fan-in` recipe. Distinct from **barrel file** (high _fan-out_ via exports).

---

## I

### incremental index

Index mode that diffs against `last_indexed_commit` (git) and only re-indexes changed files. Default mode (no flag); falls back to full rebuild only when Git cannot diff the indexed commit against HEAD.

### `codemap impact` / impact tool

Callers, subtypes and importers of a symbol or file, and what is behind them. The answer is a text: how many, how sure and where, then the direct callers with the code of their calls; `--json` / `format: "json"` gives fields. CLI: `codemap impact <target> [--in <path>] [--direction up|down|both] [--depth N] [--via dependencies|calls|imports|all] [--limit N] [--skip-via-base] [--summary] [--json]`. MCP: `impact` tool (`in`, `skip_via_base`). HTTP: `POST /tool/impact`. Replaces hand-composed `WITH RECURSIVE` queries that agents struggle to write reliably. Walks compatible graphs based on resolved target kind: **symbol** targets walk `calls`. A caller is a function in one file (or a file's top level, `<module>`), so callers that share a name are separate matches, also within one file, and each is followed on its own. `line_start` is the line of the definition; downwards it is left out when `file_path`, the file of the call, is not the file of the definition. A call leads to the definition it resolves to, whatever name it is written under; an unresolved one leads to any definition of the name in the first step up from an unscoped target. Further out, and with `--in`, when several files define the name it leads to the definition in its own file, unless it is an import codemap can't follow. Such an import is matched by the name as written, so a caller that renames it (`import { wrap as w }`, then `w()`) is not found. A name that is imported or required from a library, and in a test file a global of the test framework (`describe`, `expect`) that the project doesn't declare for all files, leads to nothing in the project, in both directions; only when the project has nothing with that name are its callers listed by name. Upwards, a call to a parameter or constant that goes no further downwards is no caller either. For a method of an object, the function that creates the object is listed too (`edge: 'created_by'`, downwards `'creates'`). That is no call, so the walk ends there; by name it is found in its own file only, or from anywhere when it is the target. Downwards, a call to a parameter or a constant is listed and goes no further (`next()`, `cb()`), unless something says what it holds: a `require` or `import()` on its line, or, for a constant, a function or class of that name in its file, or an import of that name (a namespace import or an `import()` elsewhere counts for every name of its module, and for a destructured name any import of a module does). A method of that name says nothing. A parameter stands for no import, except the one of an `import()` callback. A bare call of a whole module (`import * as ns`, `const x = require(…)`, `import x = require(…)`) leads to the function of its `export =`. A name from an object (`const { save } = store`, `const save = store.save`) also goes on when one function in the project has it. **By name:** upwards, a call that leads to a function only by its name has `edge: 'called_by_name'`, and every row that is only reachable through such a call has `by_name: true`. A name from an object that is itself a target, next to a function of that name, counts as such a call too. When several functions have the name, the call is a possible call instead, or counted in `same_name` when there are more than five. Downwards there is no mark. **Base members:** a method that overrides a base method or implements an interface member stands in for that member, also when only a subclass that inherits the method implements the interface. A call to the member reaches the method too, at every depth: `edge: 'called_via_base'`, because it may run another class. Not when the object's own class can't be that of the method, and not `super.x()`. Every row that is only reachable through such a call has `via_base: true`, also the rows behind it; a row that is reachable without one has no mark, with its shortest way of that kind. Rows come step by step, up before down. Within a step, rows without a mark come first, then those with `via_base`, then those with `by_name`; code comes before tests, and files near the definition before others. When more than 5 classes outside tests have their own version of a member, its callers are listed with `not_followed: true` and the walk ends there. `base_members` names the members that the target stands in for. `--skip-via-base` leaves all of these rows out. Downwards, a call to an interface member ends at the member, and `trace` doesn't enter the methods behind it either; its `note` says when that is the only way. **Subtypes:** a class or interface that extends or implements the target, directly or through others, is a row with `edge: 'extended_by'` or `'implemented_by'`. Its callers aren't followed. **Fields:** a function in the value of a class field (`paste = wrap(() => save())`) belongs to the field, so the walk goes on to who calls the field, and the class is a creator. Code that runs when the object is created (`total = count()`) belongs to the class in `calls`; `impact` names the field, and the walk goes on to who creates the class. **Uses without a call:** a line that uses the target in another way than calling it (`<Save />`, `list.map(save)`, `[save]`) is a row with `edge: 'used_by'`, its line in `line_start` and its code in `code`, after the callers of the first step. So is the line where React's `lazy`, `next/dynamic` or `@loadable/component` loads a default export, or where the callback of `import().then()` takes the name. The walk doesn't follow it. When `--limit` cuts the list, the callers come first. Left out: the closing tag, an assignment to a property of the target in its own file (`Save.displayName = …`), and the uses of a local variable that only shares the name of a function. A variable that was taken from an object (`const { save } = store`) gets `by_name: true`, as its calls do. **Possible calls:** a call without a known target that may lead to a step of the walk. A plain function counts only when something can hide a call of it: a file takes its module as an object, or it was passed on as a value. For it, and for every method, `possible_calls` has the calls of that name in files that import the function, its class, a class that inherits it, its file or a barrel of it, those on an object imported from such a file, and all of them when the project uses the name five times or less. These are calls on an object of unknown class. A function of an object literal may stand in for an interface that codemap doesn't see, and so may a method of a class with a base in the project that it can't follow (a type alias, a mixin): for these, the resolved calls of an interface or base member with the name count too. For any other method, the resolved calls of an interface member with its name count when the class has every required member of the interface without naming it, and a file uses both: itself, or through a function that it calls. For a static method, the static members of the class count. A function in a `namespace` or `declare module` counts like a method. A call through a key that is only known at run time (`store[key]()`) counts for the functions of its object: those of its class, its bases and its subclasses, or of the object literal that the variable holds, or of the `namespace`. When codemap can't tell the object, such a call counts only when the code that the object comes from uses what holds the function, and never for an object from a package. With a known key (a string, a constant or an enum member) it is a resolved call when the class is known, and counts for every method of that name when it isn't. For an exported function, the calls of its name in a file with `import(name)` count. `not_checked` has what could still hide a call: `same_name`, `passed_on` (uses without a call of the functions behind the target), `module_passed_on` (the lines that hand on the whole module or the object that holds the function, such as `use(module)`, `register(handlers)`, `{ ...handlers }` or `loadPage(() => import("./page"))`), `in_unnamed_objects` (the target stands in an object that no name leads to, such as `register({ save() {} })` or `self.onmessage = …`, so whoever gets it can call it), `taken_from_unknown_files` (`const { save } = await import(path)`), `outside_callers` (code that isn't in the index may call it: JavaScript calls `toJSON`, a decorator gets it, its class extends or implements something from a package, a published package offers it, or a framework loads its file), `creators`, `own_versions` (another class overrides or implements the target, and calls lead to that version, which doesn't run this one; a version that calls this one is a caller instead), `in_components` (`.vue`, `.svelte`, `.astro` and `.mdx` files that import the function, or the object, instance or class that has it), `imports_to_no_file` (imports of its name whose path leads to no file, such as `@/save` when only the bundler knows `@`) and `conditional_imports` (imports that lead to its file only under a `condition` of a `package.json`, such as `browser`). In a project with a `nuxt.config.*` or `unplugin-auto-import`, a note says that a tool can make the function known without an import. The walk doesn't follow them; **file** targets walk `dependencies` + `imports` (`resolved_path` only). A **property, getter or setter** (`target.property_kind`) has its uses as `used_by` rows, found by name in `references`: `by_name` is missing where the class of the object is known, and for a property of a class, lines on an object of an unrelated class are only counted in the note. A private `#name` (`target.is_private`) has no such rows, because the index lacks its uses. **Homonym symbols:** unscoped walks cover every definition; `--in` / MCP `in` picks one by file or folder, or by a plain file name that one of them has. No match is an error that names the files. Mismatched explicit `--via` choices land in `skipped_backends` instead of failing. The walk is breadth-first and visits each node once, at its shortest depth, so cycles end by themselves; bounded by `--depth` (default 3, 0 = unbounded but still limit-capped) and by 500 rows, or `--limit` when that is more; the direct callers are always complete. `--limit` (default 50) is the number of rows shown. Result envelope: `{answer, warning?, note?, folders?, more_folders?, target, direction, via, depth_limit, matches: [{depth, direction, edge, kind, name?, file_path, line_start?, via_base?, by_name?, not_followed?, call_lines?, calls?, call?, code?}], summary: {nodes, uses_without_call?, uses?, uses_by_name?, max_depth_reached, by_kind, terminated_by: 'depth'|'limit'|'callers_may_be_missing'|'not_everything_checked'|'exhausted'}, skipped_backends?, base_members?, possible_calls?, not_checked?}`. `callers_may_be_missing` comes with places in `possible_calls` or rows that are `not_followed`, `not_everything_checked` with `not_checked`, uses without a call, files that aren't read or skipped base members, and `exhausted` with neither. `--summary` trims `matches` for cheap CI gate consumption (`jq '.summary.nodes'`) but preserves the count. The walk is in `application/impact-engine.ts`, the answer in `application/impact-answer.ts`; CLI / MCP / HTTP all call the same `findImpact` and `formatImpact`. `sarif` / `annotations` formats not supported (impact rows are graph traversals, not findings).

### import-only file / `import_only_files`, `import_only_uses` (views)

A `.vue`, `.svelte`, `.astro` or `.mdx` file. Codemap reads the imports in its **script parts** and nothing else, so an import there counts as a use. What only a template names is not known. See [architecture.md § `import_only_files`](./architecture.md#import_only_files--import_only_uses--files-of-which-only-the-imports-are-read-views).

### `import_specifiers` (table)

Per-specifier breakdown of the `imports.specifiers` JSON blob. One row per imported binding — or one `kind='side-effect'` row for bare `import "mod"`. Columns include `imported_name`, `local_name`, `kind` in `{named, default, namespace, side-effect}`, `is_type_only`, the local binding position, and `import_id` FK to `imports`. For named imports, `imported_line` and `imported_column` locate the original name token. Powers `find-import-sites`.

### `imports` (table)

Raw `import` statements plus static `require("<string>")` calls (non-literal `require(expr)` skipped). `kind` stores `import` or `require` so refresh uses the original package conditions and entry fields. `specifiers` is JSON-encoded; `resolved_path` is non-null only when the resolver could map `source` to an indexed file. See `ImportRow` and the resolved view `dependencies`.

### `ImportRow`

TS shape for one row of the `imports` table.

### `IndexPerformanceReport`

TS shape of the `--performance` report: the time of each phase (`<phase>_ms`), their sum `run_ms`, `total_ms`, the peak memory of each phase (`peak_memory_bytes`) and the ten slowest files. `total_ms` is the wall-clock of `indexFiles` only. Setting `CODEMAP_PERFORMANCE_JSON=<path>` saves the report as JSON. Details: [architecture.md](./architecture.md) § Performance wiring.

### `IndexResult`

Public TS shape returned from `Codemap#index()` and `runCodemapIndex()`. Wall-clock + row counts + optional performance report.

---

## J

### `jsx_attributes` (table)

One row per JSX attribute on a `jsx_elements` row. `value_kind` in `{string, expression, boolean, spread, element}`. Join parent via `element_id`.

### `jsx_elements` (table)

One row per JSX element or fragment in `.tsx`/`.jsx` files and in `.js`/`.mjs`/`.cjs` files that use JSX. `parent_element_id` linked in a per-file post-insert pass. `is_fragment = 1` for `<>…</>`. `component_name` is the tag as written (`Sidebar.Tab`, `motion.div`). Powers `find-jsx-usages`.

---

## L

### language adapter

A `LanguageAdapter` registered in `src/adapters/builtin.ts` that maps file extensions to a parser (`parse(ctx) → ParsedFilePayload`). Built-ins: `builtin.ts-js` (oxc), `builtin.css` (lightningcss), one for each kind of [import-only file](#import-only-file--import_only_files-import_only_uses-views), `builtin.text` (markers-only). All adapters are built in ([Strategy](./roadmap.md#strategy)).

### `last_indexed_commit`

`meta` key holding the HEAD SHA at the end of the previous successful index run. Used by `getChangedFiles` to compute the changed set.

### lightningcss

Rust-based CSS parser (NAPI bindings). Codemap's `src/css-parser.ts` uses its visitor pattern to extract custom properties, classes, keyframes, and `@import` sources. Not a preprocessor — Sass / Less / SCSS are out of scope.

---

## M

### `codemap mcp` / MCP server

Stdio MCP (Model Context Protocol) server exposing codemap's structural-query surface to agent hosts (Claude Code, Cursor, Codex, generic MCP clients) as JSON-RPC tools — eliminates the bash round-trip on every agent invocation. **19 tools:** `query`, `query_batch`, `query_recipe`, `gate`, `save_baseline`, `list_baselines`, `drop_baseline`, `context`, `show`, `impact`, `changes`, `affected`, `trace`, `explore`, `apply`, `ingest_coverage`, `decision_surface`, `verify`, `search`. Each has a CLI twin with the same JSON payload except transport-only MCP resources (`codemap://mcp-instructions`, initialize `instructions`). Subset via **`CODEMAP_MCP_TOOLS`** ([agents.md § MCP tool allowlist](./agents.md#mcp-tool-allowlist)). **Resources:** `codemap://schema`, `codemap://skill` (topic index), `codemap://skill/<topic>` (one per topic, listed by the server), `codemap://skill/full`, `codemap://rule`, `codemap://mcp-instructions`, `codemap://recipes`, `codemap://recipes/{id}`, `codemap://files/{path}`. Resource freshness is split by contract: schema / skill resources / rule / mcp-instructions are lazy-cached per server process; recipes and files are live read-per-call so inline recency fields and index mutations by the watcher don't freeze at first read. HTTP's `GET /resources/{encoded-uri}` uses the same resource handler. **Baseline tools** (`save_baseline`, `list_baselines`, `drop_baseline`) mirror `query --save-baseline` / `--baselines` / `--drop-baseline`; **`query` / `query_recipe`** also accept optional `baseline` for one-shot row diff vs saved snapshots (same envelope as CLI `query --baseline`). **CLI twins:** `query batch`, `trace`, `explore`, `file`, `schema`, `context --include-snippets`, `ingest-coverage`. Tool input/output keys are snake_case on MCP/HTTP — Codemap's convention; CLI stays kebab. Output shape matches each tool's CLI JSON payload; MCP wraps payloads in `{content: [{type: "text", text: …}]}`. Bootstrap once at server boot; tool handlers (in `application/tool-handlers.ts`) and resource handlers (in `application/resource-handlers.ts`) are pure transport-agnostic — the same handlers serve `codemap serve` (HTTP) via `POST /tool/{name}` and `GET /resources/{encoded-uri}`. **Session lifecycle:** exits on client disconnect (stdin EOF, stdout broken pipe, parent process exit, SIGINT/SIGTERM) via `session-lifecycle.ts`; **no idle timeout** — the process stays up while the pipe is open even without tool calls (see [§ Session lifecycle](./architecture.md#cli-usage)). The watcher starts before connect and drains on exit. Implementation: `src/cli/cmd-mcp.ts` (CLI shell) + `src/application/mcp-server.ts` (engine). See [`architecture.md` § MCP wiring](./architecture.md#cli-usage).

### `query_batch`

MCP/HTTP tool and **`codemap query batch`** (`--stdin` / `--file`, optional `--summary` / `--no-summary`, `--changed-since`, `--group-by`, `--compact`) — runs N read-only SQL statements in one round-trip. Items are `string | {sql, summary?, changed_since?, group_by?}`: bare strings inherit batch-wide flag defaults; object form overrides on a per-key basis. Output is an N-element array; per-element shape mirrors single-`query`'s output for that statement's effective flag set. Per-statement errors are isolated (failed statement returns `{error}` in its slot; siblings still execute). Distinct from making `query` accept `;`-delimited batches (rejected — would need a SQL tokenizer and would diverge `query`'s output shape from its CLI counterpart). SQL-only (no `recipe` polymorphism); `query_recipe_batch` is an additive future change if a real consumer asks.

### `file_loads` (table)

What a file loads without an import, as its own text says it: `new Worker(…)`, `fork("./a.ts")`, `vi.mock("./a")`, `setupFiles` and `alias` in the config of a test runner, several files for one name in a `package.json`. `target` is the path as written; `affected` asks which file it means. Only the version in Rust fills it.

### `file_metrics` (table)

Per-file aggregate metrics (one row per indexed TS/JS file): `total_lines`, `code_lines`, `blank_lines`, `comment_lines`, plus symbol-kind counts (`function_count`, `class_count`, `interface_count`, `export_count`, `let_count`, `const_count`, `var_count`, `arrow_count`). Lines are classified by simple patterns, see [architecture § `file_metrics`](./architecture.md#file_metrics--per-file-aggregate-metrics-strict).

### `function_params` (table)

First-class function parameters — one row per leaf parameter binding, ordered by `position`. Keyed by `(file_path, owner_name, owner_kind)` to disambiguate same-name function vs method. `type_text` is the annotation as written, on one line; `default_text` is the raw default-expression source. Powers `find-by-param-type` recipe.

### markers

`TODO` / `FIXME` / `HACK` / `NOTE` comments extracted from any indexed file (TS, CSS, Markdown, JSON, YAML, …). Stored in the `markers` table; queried with SQL. See `MarkerRow`.

### `MarkerRow`

TS shape for one row of the `markers` table.

### `meta` (table)

Key-value metadata table. Holds `schema_version`, `last_indexed_commit`, `indexed_at`, `file_count`, `project_root`. `STRICT, WITHOUT ROWID`.

---

## O

### outcome aliases (`no-callers` / `deprecated` / `boundaries` / `most-imported` / `least-covered`)

Top-level CLI verbs that thin-wrap `query --recipe <id>`: `no-callers` → `exported-functions-without-callers`, `deprecated` → `deprecated-symbols`, `boundaries` → `rule-violations` with `kind=boundary`, `most-imported` → `fan-in`, `least-covered` → `exports-by-coverage`. For **git churn × complexity** use recipe **`churn-complexity`** (not the `most-imported` alias). Every `query` flag passes through (`--json`, `--format`, `--ci`, `--summary`, `--changed-since`, `--group-by`, `--params`, `--save-baseline`, `--baseline`). Mapping lives in `src/cli/aliases.ts` (`OUTCOME_ALIASES`). Capped at 5 to avoid alias-sprawl — promote a sixth only when the recipe becomes a headline outcome. Moat-A clean: the alias is a one-line rewrite, not a new primitive; the recipe IS the SQL. **Write alias (distinct):** `codemap rename` thin-wraps `apply rename-preview` (not `query --recipe`) — mapping in `src/cli/rename-alias.ts`; same Moat-A rule (no new write semantics).

### oxc-parser

Rust-based TypeScript / JavaScript parser (NAPI bindings). Codemap's `src/parser.ts` uses it to extract symbols, imports, exports, components, type members, calls, and markers from `.ts` / `.tsx` / `.js` / `.jsx` (and `.mts` / `.cts` / `.mjs` / `.cjs`).

### oxc-resolver

Rust-based import-path resolver (NAPI bindings). Uses the nearest `tsconfig.json` of each file for alias resolution (`~/utils/foo`). Produces the `dependencies` table from `imports.resolved_path`.

### oxlint

Rust-based linter. Configured in `.oxlintrc.json`. Auto-fixes most violations via `bun run lint:fix`.

### oxfmt

Rust-based formatter. Run via `bun run format` / `format:check`.

---

## P

### `ParsedFile`

TS shape returned by parse workers and built up by language adapters. Header (`relPath`, `fileRow`, `category`, `parseMs?`) plus optional row arrays per category (TS / CSS / text). Subset that adapters populate is `ParsedFilePayload`.

### parse error

A syntax diagnostic returned by a parser, or a failure thrown during parsing. Stored in `parse_errors` per file; `index_freshness.parse_error_files` counts affected files. A file may retain extracted symbols alongside diagnostics. A file that cannot be read at all is not a parse error: it stays out of the index and the run warns about it once.

### parser

Code that turns source bytes into structured rows. Three implementations: `parser.ts` (oxc), `css-parser.ts` (lightningcss), `markers.ts` (regex). Distinct from **adapter** — an adapter wires a parser to a set of file extensions.

### position / base value (`position_pct`, `base_value`)

The two columns that `query --position` and `query --base <ref>` add to a recipe with a `measure:` block (its **measured column**, plus the columns that name the thing). Position: things with a smaller value ÷ all things compared × 100, rounded down to one decimal; tests and other code apart; null below 20 things and for a value that was not measured. Each param of such a recipe declares `no_limit` or `changes_value`. Base value: the same recipe's value at the merge base. MCP/HTTP: `position`, `base` on `query_recipe`. Definition for users: [Numbers with context](../apps/docs/content/recipes/index.mdx).

### plan

A `docs/plans/<feature-name>.md` file tracking in-flight work. Created on commit; deleted when the feature ships per [README § Rule 3](./README.md#rules-for-agents).

### `references` (table)

Every identifier USE per [R.11], column-precise per [R.6]. `kind` in `{value, type, jsx, member}` and names the lookup space TypeScript resolves the identifier in: the root of an `interface … extends` or a `class … implements` entity name is `type`, a class `extends` root and a `typeof` operand (including `typeof import("pkg").X`) are `value`. `is_write` distinguishes reads from writes, also of a property (`o.x = 1`), per [R.13]; `scope_local_id` joins `scopes` in the same file. Native HTML JSX tags, attribute names, and long-hand object-literal keys are NOT emitted (they're not bindings). `kind='member'` rows DO emit for a property access with a name, `o.x` or `o["x"]` (the columns leave the quotes out) — they're skipped by the bindings resolver but available for consumers that want member-name positions.

### `runtime_markers` (table)

Operational signals worth auditing: `console.*` calls, `debugger` statements, `throw` statements, reads of environment variables. `kind` in `{console, debugger, throw, process-env, import-meta-env}`; `detail` carries the qualifier (method name, env-var name, truncated throw expression). Powers `find-console-calls` + `env-var-audit` recipes.

### `pr-comment` (CLI verb)

Markdown PR-summary renderer. `codemap pr-comment <report>...` (or `-` for stdin) reads the output of `codemap changes --json`, `codemap gate --json` or a command with `--format sarif` and writes one comment for `gh pr comment <PR> -F -`. Lists >50 entries collapse to `… and N more` with the command that lists all, and shorter ones when the comment would exceed GitHub's 65,536 characters. `--json` gives `{markdown, is_empty}` for the [GitHub Action](./architecture.md#base-index-wiring). Engine: `application/pr-comment-engine.ts`.

### receipt

The file `.codemap-managed` beside the installed skill. It names what `codemap agents install` wrote, with a hash of each part, so `agents status` finds changes and `agents uninstall` removes only Codemap's own text. See [agents.md § Receipt](./agents.md#receipt).

---

## Q

### query

Any SQL run against `.codemap/index.db` — either a **recipe** (saved SQL by id — bundled or project-local) or ad-hoc. Bundled SQL lives in `templates/recipes/`; project-local in `<state-dir>/recipes/`. **`src/application/query-recipes.ts`** is the registry/loader shim over **`recipes-loader.ts`**.

### query baseline

A snapshot of a query result set saved by `codemap query --save-baseline[=<name>]` and replayed by `codemap query --baseline[=<name>]` for added/removed diffs. MCP/HTTP twin: optional `baseline` on `query` / `query_recipe` (explicit name string; incompatible with non-`json` `format` and `group_by`). Stored in the `query_baselines` table inside `<state-dir>/index.db` (default `.codemap/index.db`; no parallel JSON files; survives `--full` and `SCHEMA_VERSION` rebuilds because the table is intentionally absent from `dropAll()`). Default name = `--recipe` id; ad-hoc SQL must pass an explicit name. Rows are compared by the recipe's [row identity](#row-identity) when it has an `identity:` or `measure:` block, otherwise by exact `JSON.stringify` equality. No "changed" category in v1.

### query recipe

See **recipe**.

---

## R

### recipe

A SQL file (plus optional sibling `.md` description) loaded into the catalog by `src/application/recipes-loader.ts`. Two sources, same shape:

- **Bundled** — ships in the npm package as `templates/recipes/<id>.{sql,md}`. Examples: `fan-in`, `deprecated-symbols`, `files-largest`.
- **Project-local** — loaded from `<state-dir>/recipes/<id>.{sql,md}` (default `.codemap/recipes/`; honors `--state-dir` / `CODEMAP_STATE_DIR`; root-only resolution; not gitignored — meant to be checked in for team review).

Run via `codemap query --recipe <id>` (alias `-r`). Project recipes win on id collision with bundled ones (`shadows: true` on the entry says so). `actions` (kebab-case verb + description, sent once per answer) live in YAML frontmatter on each `<id>.md` — uniform between bundled and project. Load-time validation rejects empty SQL and DML / DDL keywords; runtime `PRAGMA query_only=1` on `queryRows`, `executeQuery`, and `printQueryResult` (ad-hoc CLI SQL) is the parser-proof backstop. Distinct from an ad-hoc **query** (any SQL string the agent composes itself; ad-hoc SQL never carries actions).

### `recipe shadows`

Boolean flag on a project-local recipe entry that has the same `id` as a bundled recipe — `shadows: true` means "this project recipe overrides what the bundled version would have done." Surfaces in `recipes --json` and `codemap://recipes/{id}`, and as "shadows bundled" in the skill topic `recipe-catalog`. Silent at runtime: the answer of a recipe doesn't change shape.

### `recipe_recency` (table) / recipe recency / `recipeRecency: false`

Per-recipe `last_run_at` (epoch ms) + `run_count` for agent-host ranking — surfaces inline on every `recipes --json` entry and in `codemap://recipes/{id}` (live read every call). Counts only successful recipe runs; failed runs / param-validation rejections / SQL errors don't write. Default ON; opt-out via `.codemap/config` `recipeRecency: false` (short-circuits before any DB write — no rows ever land). 90-day rolling window enforced eagerly on the write path (single transactional `DELETE` + `INSERT … ON CONFLICT` inside `recordRecipeRun`); reads filter at SELECT, never mutate. Local-only — no upload primitive (resists telemetry-creep PRs by construction). Write paths — `handleQueryRecipe`, `handleAffected`, `handleTrace`, `handleExplore`, and `handleNode` in `application/tool-handlers.ts` (MCP + HTTP) and `runQueryCmd` in `cli/cmd-query.ts` + `runAffectedCmd` in `cli/cmd-affected.ts` (CLI) — each calls `tryRecordRecipeRun` (the failure-isolated wrapper around `recordRecipeRun`) from `application/recipe-recency.ts`. Failure-isolated: a recency-write throw NEVER blocks the recipe response (warning to stderr unless `quiet`). Schema: see [architecture.md § `recipe_recency`](./architecture.md#recipe_recency--per-recipe-last-run--run-count-user-data-strict-without-rowid).

### research

A snapshot-style note under `docs/research/` capturing a competitive scan or evaluation. Closed per [README § Closing research](./README.md#closing-research) — **default lift + delete**; rejected-only keep with a status header.

### resolution coverage / `resolution_coverage`

Per-index classification of imports. **Resolved** imports target an indexed local file. **Not indexed** imports target a file within the project root that the index omitted. **External** imports target `node_modules` or are bare specifiers that match neither a tsconfig alias nor a package of the project. **Unresolved** imports are local references whose resolution produced no in-root target. These include relative and absolute paths, `#` subpaths, tsconfig aliases, and the project's own packages, also when nothing is installed. Alias matching uses the effective `compilerOptions.paths` of the tsconfigs above the importing file, or of the configured one, including inheritance through `extends`. The pattern `*` matches every package name and does not count. Stylesheets have no aliases or self-references: a missing `./a.css` or `/a.css` is unresolved, and so is a missing `a.css` unless a package with that name is installed. A missing `theme/a.css` is external, because it looks like a path inside a package.

`unresolved_ratio = (unresolved + not_indexed) / (resolved + unresolved + not_indexed)`. The ratio is zero when there are no local imports. `top_unresolved` and `top_not_indexed` each list up to five specifiers by descending count, with ties sorted by specifier.

Empty `impact`, `affected`, and `trace` results warn when the ratio reaches 20% across at least five local imports. Terminal `impact` and `affected` print the warning to stderr. The `affected` array keeps its shape on MCP and HTTP. MCP uses a separate `@codemap/graph_warning` block, and HTTP exposes the warning in `X-Codemap-Graph-Warning`. Use `decodeURIComponent` on the header to recover escaped characters.

### resolver

`oxc-resolver`, configured by `src/resolver.ts`. Maps import specifiers to absolute file paths using `tsconfig` aliases.

### `ResolvedCodemapConfig`

TS shape after `resolveCodemapConfig()` fills defaults and absolutifies paths. Stored in process-global runtime by `initCodemap`. Distinct from **`CodemapUserConfig`** (the user-facing input shape with optional fields).

### roadmap

`docs/roadmap.md`. Forward-looking only; shipped items are removed (see [README § Rule 2](./README.md#rules-for-agents)). Holds the canonical [Non-goals (v1)](./roadmap.md#non-goals-v1) list.

### row

One record in a SQLite table. Each table has a corresponding TS interface (`FileRow`, `SymbolRow`, …) so reads via `db.query<RowType>(sql).all()` are typed.

---

### row group

The rows of a recipe that are one finding, such as all files of an import cycle. The `group:` block in the recipe's frontmatter names the `column` with the same value in all of them, and the `noun` for the count. Gates, `--summary`, `--group-by` and the badge count groups; every row is still listed. Not to be confused with `--group-by`, which sorts any rows by owner, folder or package.

### row identity

The projection of a query row onto its identity columns, serialized as `row_key` with `codemap query --json --with-row-keys`. Recipes can declare the columns in frontmatter with `identity:`; without it, a recipe with a `measure:` block uses its `path` and `name` columns, and one with a `group:` block leaves out the column that groups the rows. For all other rows, the default skips line and column positions and integer values in columns named `id` or ending in `_id` (case-insensitive). A scope path stands in a key without its running numbers: `run.$anon_4` is `run.$anon`. Multiple rows can share a key by design. For per-occurrence keys, declare an `identity` that uses stable columns to distinguish each occurrence. The introduced gate scope uses these keys as a multiset. Each base occurrence matches one head occurrence with the same key. Any excess head rows count as introduced. A base row about a file that Git calls renamed gets the path of now first.

## S

### script part

The code inside of a file in another language: a `<script>` in `.vue` and `.svelte` files, the frontmatter and the bundled scripts of an `.astro` file, the imports and exports between the text of an `.mdx` file. Found by `script-parts.ts`. See [architecture.md § Script parts](./architecture.md#script-parts).

### `scopes` (table) / scope tracker

Lexical scope graph per [R.11]. Composite PK `(file_path, local_id)` with module scope at `local_id = 0` and nested scopes incrementing. Kinds: `module / function / arrow / class / method / interface / type-alias / namespace / for / catch`. `parent_local_id` walks the chain. Anonymous scopes (callbacks, catch, for, class expressions) get owner*symbol_name=NULL. A function expression with its own name that no variable or member holds has that name in its row, but no symbol, and `calls` treats it as unnamed; the tracker (`createScopeTracker`) emits `$anon*<localId>`segments in`scopeStr`so sibling anons don't collide on`calls.caller_scope`. Foundation for bindings resolution.

### schema

Conceptually, the structure of the SQLite database — every table, column, constraint, and index. Defined by **DDL** in `src/db.ts`. Versioned by **`SCHEMA_VERSION`**. Documented in [architecture § Schema](./architecture.md#schema).

### `SCHEMA_VERSION`

Integer constant in `src/db.ts`. Bumped only for rebuild-forcing DDL changes; additive tables / columns / indexes can land through `CREATE ... IF NOT EXISTS` without a version bump. `createSchema()` reads `meta.schema_version` and triggers a full rebuild on mismatch.

### Session lifecycle

Long-running transport shutdown rules in `src/application/session-lifecycle.ts`. **MCP:** `createStdioDisconnectMonitor` exits `codemap mcp` on client disconnect (stdin EOF, stdout `EPIPE`, boot parent PID gone, SIGINT/SIGTERM). **No idle timeout** — the process stays up while stdio is open even without tool calls; IDE hosts do not respawn MCP mid-session. **HTTP:** the first request other than `GET /health` starts the watcher (`createManagedWatchSession`), which stays open until the server stops. See [architecture.md § Session lifecycle wiring](./architecture.md#session-lifecycle-wiring).

### show

`codemap show <name>` — one-step lookup that returns metadata (`file_path:line_start-line_end` + `signature` + `kind`) for symbol(s). **Fast tier (equality index):** positional `<name>` or lone `name:Token` with no `%` wildcard and no other query fields — same rows as exact `<name>`. **Slow tier:** `name:` with `%` as wildcard (`_` is an ordinary character), multi-field `--query`, or free text (`name LIKE`). **Exact mode flags:** `--kind`, `--in` (positional only). `--print-sql` prints Moat-A equivalent SQL. Output: `{matches, disambiguation?}`. **`--source`** adds to each match `source` (file lines from disk at `line_start..line_end`), `stale` and `missing` (the file is gone). `stale: true` appears only when the index could not be refreshed first (automatic indexing off, or an edit during the call): the file changed, so the lines may have moved. MCP: `show` with `{name}` or `{query}`, plus `source: true`. Distinct from hand-composed `query` SQL. See [`architecture.md` § Show wiring](./architecture.md#cli-usage).

### search

`codemap search <text>` — every line of the project's files that contains a text or matches a regular expression, with the function around it, by the name that `impact` accepts. Reads the files that Git doesn't ignore, indexed or not, and needs no index. Hits come in three **sections**, in this order: `code`, `tests`, `other`. MCP and HTTP: `search` with `{texts}`, the same answer. Not to be confused with `show --query`, which looks up names. Wiring: [architecture.md § CLI usage](./architecture.md#cli-usage).

### `hits`

The temporary table with every line of a text search, for one query: `codemap query --text <text> "SELECT … FROM hits"`, `texts` over MCP and HTTP, or a recipe with the parameter `text`, such as `find-text`. Never stored in the index. `symbol_id` joins with `symbols.id`. Wiring: [architecture.md § CLI usage](./architecture.md#cli-usage).

### `suppressions` (table) / `// codemap-ignore-next-line` / `// codemap-ignore-file`

Opt-in substrate. Markers parser recognises `// codemap-ignore-next-line <recipe-id>` and `// codemap-ignore-file <recipe-id>` directives (also `#`, `--`, `<!--`, `/*` leaders for non-JS files) and writes to `suppressions(file_path, line_number, recipe_id)`. Two scopes encoded by `line_number`: positive integer = next-line (the directive sits one line above; `line_number` points at the suppressed line), `0` = file scope. Recipe authors opt in by `LEFT JOIN suppressions s ON s.file_path = … AND s.recipe_id = '<id>' AND (s.line_number = 0 OR s.line_number = <row's line>) WHERE s.id IS NULL`; ad-hoc SQL is unaffected. **Stays consistent with the "no opinionated rule engine" Floor** — no severity, no suppression-by-default, no universal-honor; the suppression is consumer-chosen substrate. The leader regex requires the directive to start a line (modulo whitespace) so it never matches inside string literals — both this clone's tests and recipe `.md` examples use the directive in prose without polluting the index. Bundled recipes that opt in: `exported-functions-without-callers` (next-line + file), `unimported-exports` (file scope only — exports table has no `line_number` column).

### `codemap watch` / watch mode

Long-running process that subscribes to filesystem changes (one system watch for the whole tree on macOS and Windows, [chokidar v5](https://github.com/paulmillr/chokidar) elsewhere) and re-indexes only the changed files via `runCodemapIndex({mode: 'files'})`. Eliminates the "is the index stale?" friction every CLI / MCP / HTTP query rides on today: agents in long sessions or multi-step refactors can `query` immediately after editing without remembering to reindex. Debounced (default 250 ms) so a burst — `git checkout`, `npm install`, multi-file save — collapses to one reindex call. Filters event paths the same way the indexer does (what `include` matches + project-local recipes; skips `node_modules`, `.git`, `dist`, etc.). SIGINT / SIGTERM drains pending edits before exit. Three shapes:

- **Standalone**: `codemap watch` — foreground process; logs `reindex N file(s) in Mms` per batch unless `--quiet`.
- **Combined with MCP**: `codemap mcp` — boots stdio MCP server + watcher in one process by default since 2026-05; agents never hit a stale index. Pass `--no-watch` to disable. Watcher starts right after MCP connect; stops on client disconnect (not on idle silence — see [§ Session lifecycle](./architecture.md#session-lifecycle-wiring)).
- **Combined with HTTP**: `codemap serve` — boots HTTP server + watcher by default; CI scripts / IDE plugins read live data. Pass `--no-watch` to disable. Watcher starts on the first request other than `GET /health` and stays open until the server stops.

`CODEMAP_WATCH=0` (or `"false"`) is the env-shortcut for opting out of the default-ON watcher on `codemap mcp` / `codemap serve` — useful for IDE / CI launches that can't easily edit the spawn command. `CODEMAP_WATCH=1` turns the watcher on where codemap would leave it off, such as WSL `/mnt/*` mounts. Implementation: `src/cli/cmd-watch.ts` (CLI shell) + `src/application/watcher.ts` (engine — pure debouncer; injectable backend) + `src/application/native-watch-backend.ts`. See [`architecture.md` § Watch wiring](./architecture.md#cli-usage).

### `codemap serve` / HTTP server

Long-running HTTP server exposing the same tool taxonomy as `codemap mcp` over `POST /tool/{name}` for non-MCP consumers (CI scripts, simple `curl`, IDE plugins that don't speak MCP). Default bind **`127.0.0.1:7878`** (loopback only — refuse `0.0.0.0` unless explicitly opted in via `--host 0.0.0.0`; any **`127.0.0.0/8`** address counts as loopback for the token rule); `--token <secret>` is optional on loopback binds and **required** on non-loopback binds — when set, every request needs `Authorization: Bearer <secret>`. HTTP returns each tool's native JSON payload directly (NOT MCP's `{content: [...]}` wrapper); `query` / `query_recipe` match `codemap query --json` row arrays unless `summary` / `group_by` reshape the envelope, or `baseline` returns a diff envelope (incompatible with non-`json` `format` / `group_by`; save/list/drop remain separate tools); parity twins (`query batch`, `trace`, `explore`, `file`, `schema`, `context`, `ingest-coverage`) always emit JSON on CLI without `--json`; other tools match their CLI `--json` payloads when that flag is set; `format: "sarif"` payloads ship as `application/sarif+json`, `format: "annotations"` / `"mermaid"` / `"diff"` / `"badge"` (markdown) as `text/plain; charset=utf-8`, `format: "diff-json"` / `"codeclimate"` / `"badge"` + `badge_style: "json"` as `application/json; charset=utf-8`. Routes: `POST /tool/{name}` (every MCP tool), `GET /resources/{encoded-uri}` (resource handler for `codemap://recipes`, `codemap://recipes/{id}`, `codemap://schema`, `codemap://skill`, `codemap://skill/<topic>`, `codemap://skill/full`, `codemap://rule`, `codemap://mcp-instructions`, `codemap://files/{path}`), `GET /health` (auth-exempt liveness probe — does not start the watcher), `GET /tools` / `GET /resources` (catalogs). The watcher is started by the first request other than `GET /health` and kept open until the server stops. Pure transport — same `tool-handlers.ts` / `resource-handlers.ts` MCP uses; no engine duplication. Errors → `{"error": "..."}` with HTTP status 400 / 401 / 403 / 404 / 500 / 503. SIGINT / SIGTERM → graceful drain. Every response carries `X-Codemap-Version: <semver>`. **CSRF + DNS-rebinding guard:** every request (including auth-exempt `/health`) is evaluated against `Sec-Fetch-Site` / `Origin` / `Host` when present — modern browsers send `Sec-Fetch-Site` and `Origin` on cross-origin fetches (header presence varies by request type, browser, and privacy settings), so the guard rejects browser-driven cross-origin requests like a malicious local webpage `fetch`-ing `http://127.0.0.1:7878/tool/save_baseline` to mutate `.codemap/index.db`. `Host` mismatch on a loopback bind blocks DNS rebinding (an attacker resolving `evil.com` to `127.0.0.1` post-load). Non-browser clients (curl, fetch from Node, MCP hosts, CI scripts) typically omit these headers and pass through. Implementation: `src/cli/cmd-serve.ts` (CLI shell) + `src/application/http-server.ts` (transport). See [`architecture.md` § HTTP wiring](./architecture.md#cli-usage).

### Code Climate format (`codeclimate`)

GitLab [Code Quality](https://docs.gitlab.com/ee/ci/testing/code_quality.html) JSON array emitted by `codemap query --format codeclimate` (MCP/HTTP: `format: "codeclimate"`). One object per locatable row (`file_path` / `path` / `to_path` / `from_path` + optional `line_start`); flat `severity: "minor"` in v1; `location.lines.begin` defaults to `1` without `line_start`; stable SHA-256 fingerprints (recipe + path + line + check name + row message) for GitLab dedup. Aggregate recipes emit `[]` + stderr warning. Incompatible with `--summary` / `--group-by` / baseline.

### Badge format (`badge`)

The number of rows or [groups of rows](#row-group), for a README or CI log. CLI: `codemap query --format badge` prints `codemap: N found`, or `codemap: not measured` when the index lacks what the query needs. `--badge-style json` prints what a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge) reads (`{schemaVersion, label, message, color}`) plus `count`, `null` when not measured. The colour doesn't judge: blue, or light grey when not measured. MCP/HTTP: `format: "badge"` + optional `badge_style`.

### SARIF

[SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) — Static Analysis Results Interchange Format. JSON envelope GitHub Code Scanning consumes natively. Codemap emits SARIF via `codemap query --format sarif` (or `format: "sarif"` on the MCP `query` / `query_recipe` tools). Rule id is `codemap.<recipe-id>` for `--recipe`; `codemap.adhoc` for ad-hoc SQL. Location columns auto-detected (`file_path` / `path` / `to_path` / `from_path` priority; `line_start` + optional `line_end` for region). Aggregate recipes (`index-summary`) emit `results: []` + a stderr warning. Incompatible with `--summary` / `--group-by` / baseline (different output shapes). Default `result.level` is `"note"`; per-recipe override deferred to v1.x. See [`architecture.md` § Output formatters](./architecture.md#cli-usage).

### skill

A `.agents/skills/<name>/SKILL.md` file with YAML frontmatter. Longer than a rule; describes a complete agent workflow. Distinct from a **rule** (shorter, normative). The bundled codemap skill is served in layers: `codemap skill` / `codemap://skill` print a **topic index** (one line per topic saying when to reach for it and how to fetch it), `codemap skill <topic>` / `codemap://skill/<topic>` print one topic, and `codemap skill --full` / `codemap://skill/full` print the complete document. How topics are assembled: [`agents.md` § Section assembler](./agents.md#section-assembler-and-genmd).

### starter skill

The small `SKILL.md` that `codemap agents install` writes into a project. It says when Codemap helps and to run `codemap skill`, which serves the long text of the installed version. Source: `templates/starter-skill.md`. See [agents.md](./agents.md).

### `STRICT`

SQLite per-table option enforcing column types at insert time. Every Codemap table uses `STRICT`.

### `symbols` (table)

Functions / consts / classes / interfaces / types / enums, plus class members (`method`, `property`, `getter`, `setter`) and functions that an object or an assignment stores under a fixed name (`method`, `getter`, `setter`). A class field that holds a function is a `method`, with the columns of a method; other fields are `property`. The methods of a class expression have rows too, with the variable or field that holds the class as `parent_name` (else the class's own name, else the function around it); the class itself has none. A variable that holds a function in a wrapper call such as `memo(…)` is a `function` (see [`calls`](#calls-table)). TypeScript `namespace` and `module` declarations use kind `namespace`; a namespace inside `declare global` carries a `global namespace X` signature because that body is a separate declaration space from a file-local `namespace X` of the same name, and a function there carries `global f(): void`. Each segment of a dotted namespace owns its own lexical scope. For namespace members, `is_exported` tracks explicit exports from the enclosing namespace and implicit exports of dotted segments, and every member of an ambient namespace/module body (`declare namespace`, a `declare module "x"` body, any `.d.ts`) is exported: ambient bodies export everything unless a standalone export list or `export =` opts out, while a `declare global` body exports nothing to the file. A module-level `declare function` has a `function` row with `body_line_count` NULL; its overloads share one row, at the first signature. Class and namespace members carry the nearest named owner in `parent_name`; methods of an object carry the function around the object, NULL at module scope. Function-shaped rows may carry `return_type`, `is_async`, and `is_generator`. JSDoc tags in `doc_comment` power the `deprecated-symbols` and `visibility-tags` recipes. `members` is JSON for enums. See `SymbolRow`.

### `SymbolRow`

TS shape for one row of the `symbols` table.

---

## T

### `try_catch` (table)

One row per `TryStatement`. Flags include `catch_is_empty` (no statement in the catch body), `catch_logs_only` (catch body only calls `console.*`) and `catch_rethrows`. Powers `find-swallowed-errors`.

### `test_suites` (table)

Test metadata — describe / it / test / suite / context blocks with skip/only/todo/conditional flags and detected `framework` in `{vitest, jest, bun-test, node-test, mocha, pytest, unittest, unknown}`. Framework detection is per-file from imports (mixed-framework codebases handled automatically). `parent_suite_id` resolves nested describes. Powers `find-skipped-tests` + `tests-by-file` recipes.

### targeted reindex

Index mode that re-parses only the explicit file paths passed to `--files`. Skips git diff and the full glob. See `targetedReindex` in `src/application/index-engine.ts`.

### tinyglobby

The glob implementation used on both Bun and Node (since the `collectFiles` refactor in PR #96 — `Bun.Glob` has no `ignore` option so the post-filter walked `node_modules` etc.; tinyglobby with `ignore` is ~12× faster). Returns POSIX-separated paths regardless of OS.

### tracer bullet

A small end-to-end vertical slice (see [`.cursor/rules/tracer-bullets.mdc`](../.cursor/rules/tracer-bullets.mdc)). Used in PRs to validate the critical path before expanding.

### `type_heritage` (table)

One row per `extends` / `implements` edge on a class, a class expression or an interface. Populated at parse from oxc AST; `heritage-resolver` (pass 2, after bindings) fills `base_file_path` / `base_symbol_id` and sets `resolution_kind` (`same-file`, `imported`, `qualified-unresolved`, `unresolved`). Non-simple expression bases use `base_qualified_name = '(expression)'` and stay out of recipe walks. Incremental runs re-resolve the rows of changed files and of files that import a changed name (directly or through named and `export *` barrels). Powers `type-ancestors` and `type-descendants` recipes. **`file_path` param:** on `type-ancestors` it disambiguates the start symbol only; on `type-descendants` it also filters output to descendants in that file.

### `type_members` (table)

Properties and method signatures on interfaces and object-literal types, intersections included, with `doc_comment` and `line_start`. `symbol_name` references the parent `symbols.name`. `type` is null when the parser can't reconstruct the annotation. See `TypeMemberRow`.

### `TypeMemberRow`

TS shape for one row of the `type_members` table.

---

## U

---

## V

### `codemap verify`

CLI subcommand checking citations against a decision surface and the current index: it re-runs the surface's own statement with its recorded params and reports every cited `signal_id` as `valid` (present, evidence unchanged) | `stale` (present, evidence changed) | `unknown` (malformed — a broken `sig_` token in scanned text — not in the surface, or the row is gone). Citations come from repeatable `--cite <signal_id>` and/or `--doc <path>` (scanned for `sig_` tokens). Exits `0` when all are valid, `1` when any is stale or unknown, `2` on usage/config errors (unreadable surface, params that no longer bind, index-schema mismatch). Refreshes the index first like `query`; `--no-auto-index` opts out. MCP/HTTP is [#339](https://github.com/stainless-code/codemap/issues/339).

### visibility tag

A JSDoc tag controlling export visibility — `@public`, `@internal`, `@private`, `@alpha`, `@beta`. Parsed from `doc_comment` at parse time (line-leading match) and stored in the `symbols.visibility` column (TEXT, NULL when no tag). The `visibility-tags` recipe filters on `WHERE visibility IS NOT NULL`. `@deprecated` is a related but separate JSDoc tag — surfaced via `WHERE doc_comment LIKE '%@deprecated%'` in the `deprecated-symbols` recipe (no dedicated column; deprecation is orthogonal to visibility, not a 6th value).

---

## W

### WAL

Write-Ahead Log mode. Set by `PRAGMA journal_mode = WAL` on every `openDb()`. Why `.codemap/index.db-wal` and `.codemap/index.db-shm` files exist alongside `.codemap/index.db`. Allows concurrent readers during writes.

### `WITHOUT ROWID`

SQLite per-table option that stores data directly in the primary key B-tree, eliminating a rowid lookup indirection. Used on `dependencies` (composite PK) and `meta` (single-column TEXT PK).

### worker pool

Parallel parse workers in `src/worker-pool.ts`. Bun `Worker` on Bun, Node `worker_threads` on Node. Used during indexing (full rebuild and incremental file batches).
