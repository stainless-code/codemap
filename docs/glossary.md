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

Says whether an `affected` test list is complete: `{tests, max_depth_reached, terminated_by, coverage}`. `terminated_by` is `depth` only when a file past `max_depth` was left unvisited, `unresolved` when an import could not be checked against a deleted file, or a `package.json` above an affected file could not be read, else `exhausted`. `coverage` is the `index_freshness.coverage` shape with `anchors` replaced by `anchor_count`, the same on CLI, MCP and HTTP. CLI: `codemap affected --json --with-summary` prints `{matches, summary}`. MCP: last block, `@codemap/affected_summary`. HTTP: `X-Codemap-Affected-Summary`. The row array never changes.

### package fallback (`package_fallback`)

What `affected` does where an import of an **own package** (a folder with a named `package.json`) leads to a build without a certain source, to a hand-written declaration, or nowhere: the importing file counts as dependent on the whole package, or on less when the manifest names the source: only on the entry files if all are TypeScript, and for a subpath on the folder of its TypeScript source. A test that only this finds carries `package_fallback`, the import and its file as `specifier (file)`. A test that followed imports reach within `max_depth` is never marked.

### agent rule

A `.agents/rules/<name>.md` file with YAML frontmatter. Distinct from a **skill** (longer, scenario-specific). Distinct from a **bundled recipe** (which is SQL, not Markdown).

### `apply_rows` (MCP tool / CLI mode)

Second apply transport for **caller-supplied** hunks — same `{file_path, line_start, before_pattern, after_pattern}` contract as [`codemap apply`](#codemap-apply--apply-tool) but **no recipe policy gates** (`auto_fixable`, `apply.autoApplyRecipes`, or `--force`). CLI: `codemap apply --rows -` (stdin JSON array) or `codemap apply --rows path.json`. MCP / HTTP: `apply_rows` with `{rows, dry_run?, yes?}`. Both CLI and MCP/HTTP validate the array and refuse malformed rows (missing fields, non-positive `line_start`, empty `before_pattern`, or an empty array) instead of silently skipping them; CLI errors name the offending field. An anchored CLI row `{row, evidence_hash}` must carry `evidence_hash` or it is refused. Use when an agent or external codemod already materialised rows; use `apply` + a recipe id when the index should synthesise rows from SQL. Unified diffs: [`apply_diff_input`](#apply_diff_input-mcp-tool--cli-mode). Writes still require non-TTY consent (`--yes` / `yes: true`). Distinct from `query --format diff-json` (read-only preview).

### `apply_diff_input` (MCP tool / CLI mode)

Third apply transport for **caller-supplied unified diff text** — parses git-style hunks into the row contract, same executor as `apply_rows` (no recipe policy gates). CLI: `codemap apply --diff-input <file>`. MCP / HTTP: `apply_diff_input` with `{diff_text, dry_run?, yes?, commit_message?}`. It applies only existing-line replacements with equal removed/added counts per block, matching context checked in hunk order against the evolving file, and no hunk lacking the context `git apply` requires; replacing a blank line is refused because an apply row cannot express an empty `before_pattern`. Insertions, deletions, newline changes, new/deleted/renamed files, mode changes, binary diffs, malformed headers, extra hunk-body lines after the counts, and non-diff text are refused before any write. Preamble text (`git show`, `format-patch`) is ignored and blank lines inside a hunk are empty context lines. Hunk refusals name the file, hunk and a `git apply` hint; file-level refusals name the file, and non-diff input names none. Optional `commit_message` runs `git add` + `git commit` on touched files after a clean apply (recipe `apply` supports the same).

### `codemap apply` / apply tool

Substrate-shaped fix executor — reads the same row contract `--format diff-json` emits and applies hunks to disk. Recipe SQL is the synthesis surface; codemap is the executor (Moat-A — verdict-shape "should we fix this?" stays on the recipe author). **Three CLI input modes** (mutually exclusive): (1) **recipe** — `codemap apply <recipe-id> [--params k=v[,k=v]]`; MCP/HTTP `apply` `{recipe, params?, dry_run?, yes?, force?, until_empty?, max_passes?, commit_message?}`. (2) **rows** — `codemap apply --rows -|<file.json>`; MCP/HTTP [`apply_rows`](#apply_rows-mcp-tool--cli-mode). (3) **diff** — `codemap apply --diff-input <unified-diff>`; MCP/HTTP [`apply_diff_input`](#apply_diff_input-mcp-tool--cli-mode). Shared flags: `--dry-run` (phase-1 only), `--yes` (skip TTY prompt; required for non-TTY writes), `--json`. **Recipe-only flags:** `--force` / MCP `force` (bypass `auto_fixable` + allowlist); `--until-empty` / `until_empty` + `--max-passes` / `max_passes` (fixpoint on recipe `apply` only). **Git commit:** `--commit` / `commit_message` on recipe `apply` and `apply_diff_input`. **diff-json preview:** each hunk includes `ambiguity_count` (occurrences of `before_pattern` on the line that no row claimed); rows sharing a line collapse into one hunk showing every edit. **Policy (recipe mode only):** recipes with `auto_fixable: false` in `<id>.md` frontmatter reject writes unless `--force` / MCP `force: true`; `apply.autoApplyRecipes` in [user config](./architecture.md#user-config) allowlists recipe ids for non-interactive CLI without `--yes` (MCP/HTTP writes still need `yes: true`). Bundled diff-shape recipe ids: `rename-preview`, `migrate-import-source` (`auto_fixable: true`); `unused-imports`, `migrate-deprecated`, `migrate-jsx-prop` (force-gated unless allowlisted). **`rename-preview` homonyms:** pass `define_in=<symbols.file_path>` to scope the rename to one definition; omit to union all homonyms (use `find-symbol-references` to pick the anchor first). CLI shorthand: `codemap rename <old> <new> [--define-in <file_path>] [--in-file <prefix>] [--kind <k>]` → `apply rename-preview` (thin alias — same recipe + policy gates). **`--commit` / `commit_message`:** recipe `apply` and `apply_diff_input` only (not `apply_rows`); with `--until-empty`, commit only when `terminated_by` is `empty`. **Phase 1** resolves every row to a column span on its line (`src/line-edits.ts`: the row's `column_start` hint when the line still holds the pattern there, else the leftmost occurrence no earlier row on that line owns), so several rows may address one line and each edits its own occurrence; conflict reasons (`file missing` / `line out of range` / `line content drifted` / `path escapes project root` / `path is a symlink` / `path targets Git metadata` / `file content changed since rows were computed` / `file is not valid UTF-8` / `invalid if_hash` / `invalid column_start` / `duplicate edit on same line` — the last only when a row has no distinct span left, identical or overlapping). A present `column_start` that is not a non-negative integer is refused as `invalid column_start`, never scanned to another occurrence. **Phase 2** (gated on `!dryRun && zero conflicts`) applies each line right-to-left across its claimed columns via sibling temp + `renameSync` per file; **all-or-nothing** across files on conflicts (no cross-file rollback on crash mid-phase-2). **Q6 gate** — TTY without `--yes` prompts `Proceed? [y/N]`; MCP/HTTP have no prompt path. Result envelope: `{mode, applied, files, conflicts, summary}` (+ optional `passes`, `terminated_by`). Re-apply on stale disk → `line content drifted`; re-index then vacuous zero-row pass (Q7). Engine: `application/apply-engine.ts` (`applyDiffPayload`); orchestration: `application/apply-run.ts`. Full transport matrix: [`architecture.md` § Apply — input modes](./architecture.md#apply--input-modes-transport-and-policy). Boundary kit: [§ Boundary verification — apply write path](./architecture.md#boundary-verification--apply-write-path).

### audit

Two-snapshot structural-drift command: `codemap audit` diffs the live `<state-dir>/index.db` (default `.codemap/index.db`) against a base snapshot and emits `{head, deltas}` where each `deltas[<key>]` carries `{base, added, removed}`. v1 ships three deltas: `files`, `dependencies`, `deprecated`. Each delta pins a canonical SQL projection (in `V1_DELTAS`) and a required-columns list — projects baseline rows down to that subset before diffing so schema bumps that add columns don't break pre-bump baselines. Primary snapshot sources: `--baseline <prefix>` (auto-resolve `<prefix>-files` / `<prefix>-dependencies` / `<prefix>-deprecated` from `query_baselines`) and `--base <ref>` (`git read-tree` + `git checkout-index` + reindex — see [`audit --base <ref>`](#audit---base-ref--git-ref-baseline)) are **mutually exclusive**; `--<delta>-baseline <name>` per-delta overrides **compose** with either primary source. Distinct from `codemap query --baseline` (that's one query, one diff; audit composes multiple per-delta diffs into one envelope). Distinct from code-quality audit tools (e.g. `knip` for unused exports, `jscpd` for duplication, framework-specific complexity linters) — those produce verdicts on dead code / dupes / complexity, which are explicit non-goals per [`roadmap.md` § Non-goals (v1)](./roadmap.md#non-goals-v1); codemap audit stays structural.

### `audit --base <ref>` / git-ref baseline

Ad-hoc audit snapshot from any git committish (`origin/main`, `HEAD~5`, `<sha>`, tag, …). the sha's tree is loaded into a temporary index beside the entry (`git read-tree` with `GIT_INDEX_FILE` on the temp file) and checked out with `git checkout-index --prefix=` into `<projectRoot>/.codemap/audit-cache/v<schema>.3-<sha>/` — the user's own index is never touched, `export-ignore` files are included and `export-subst` keywords stay literal — a plain extracted tree with no `.git` artifact and no registered git worktree, so `git clean -xdf` and `rm -rf` both sweep it without flag escalation. A copy of the project's index, updated to that commit, becomes the entry's `.codemap/index.db` (from nothing when [settings, schema or too many files differ](./architecture.md#base-from-the-finished-index)), then per-delta canonical SQL runs on that DB vs the live one. Cache key is the **resolved sha** (`git rev-parse --verify`), so `--base origin/main` and `--base <sha>` (when they point at the same commit) share one cache entry. When the project is a folder inside its repository, the entry name also carries a short hash of that folder, because the entry keeps the repository layout. **Atomic populate** — per-pid temp dir + POSIX `rename`; concurrent processes resolving the same sha race-safely without lock files. Eviction: hardcoded LRU 5 entries / 500 MiB. Per-delta `base.source` is `"ref"` (vs `"baseline"`) and the delta carries `base.ref` (user-supplied string) + `base.sha` (resolved). Each `added` row carries **`attribution: introduced | inherited`** — finding key (`requiredColumns` → `JSON.stringify`) vs merge-base index; filter branch-only deltas with `jq 'select(.attribution == "introduced")'`. `--summary` adds `added_introduced` / `added_inherited` counts per delta. Mutually exclusive with `--baseline <prefix>`; composes orthogonally with per-delta `--<delta>-baseline <name>` overrides. Hard error on non-git projects (no graceful fallback — there's no meaningful "ref" without git). Both transports (MCP `audit` tool's `base?` arg, HTTP `POST /tool/audit`) call the same `runAuditFromRef` engine in `application/audit-engine.ts`.

### `attribution` (audit delta)

Row metadata on `deltas[<key>].added[]` when `base.source` is `"ref"` (`audit --base`). **`introduced`** — finding key absent at merge base (branch-new drift). **`inherited`** — key present at merge base (e.g. multiset surplus on pre-existing debt). Not a verdict primitive ([Moat A](./roadmap.md#moats-load-bearing)); baseline-prefix audits omit the field. Key helper: `findingKey(row, spec)` in `audit-engine.ts`.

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

Call expressions and constructor calls, one row per call. `caller_name` is the nearest enclosing function, method or class declaration with a name; a call inside an unnamed callback belongs to it, and a call in the body of a class declaration belongs to the class. A function that an object, a class field or an assignment stores under a fixed name (`{ a() {} }`, `a = () => {}`, `exports.a = function () {}`) has that name ([#592](https://github.com/stainless-code/codemap/issues/592)). A variable or class field that holds a function in a call of `memo`, `forwardRef`, `observer`, `useCallback`, `useEvent`, `useStableCallback`, `debounce` or `throttle` (also as `React.memo`, also nested) gives the function its name; a function passed to any other call has none ([#520](https://github.com/stainless-code/codemap/issues/520)). Without a name the caller is `<module>`, also inside unnamed functions at module scope. `caller_scope` is a dot-joined path such as `UserService.run`, with `$anon_<localId>` segments for unnamed scopes, `$member_<localId>.name` for functions stored under a member name, and `<module>` only for calls directly at module top level.

`provenance` is `ast` for extracted calls, `NULL` for legacy AST rows, or `heuristic` for opt-in callback synthesis. `creates` marks a row that is no call: `caller_name` creates the object that holds the function `callee_name`. `impact`, `trace`, `explore` and `node` follow it, so whoever uses `makeStore()` is found for a change in what its `save()` calls. Named import aliases, direct namespace member calls and calls on an object whose class or interface is known can bind to a symbol while preserving `callee_name` as written. Function values and JSX tags provide reference evidence for dead-code recipes. See [the calls schema and resolver](./architecture.md#calls--function-scoped-call-edges-one-row-per-call-strict).

### `CallRow`

TS shape for one row of the `calls` table. Maps 1:1 to the SQLite columns, including optional **`provenance`** (`'ast'` | `null` | `'creates'` | `'heuristic'`).

### category

The extraction path a file took during parsing. One of `ts`, `css`, or `text`. Stored on `ParsedFile.category`, not on a SQLite table. See `ParsedFile`.

### `.codemap/` / `<state-dir>` / `CODEMAP_STATE_DIR`

The codemap state directory under `<project_root>` — holds `index.db` (+ WAL / SHM), project-local `recipes/`, `config.{ts,js,json}`, and the self-managed `.gitignore` (per plan §D7 + D11). Default name `.codemap/`; override via `--state-dir <path>` CLI or `CODEMAP_STATE_DIR` env (relative paths resolve against `<project_root>`). Resolved at bootstrap, not via the config file (chicken-and-egg). **`audit --base` cache** is always at `<projectRoot>/.codemap/audit-cache/v<schema>.3-<sha>/` (hardcoded; does not follow `--state-dir`). Engine: `src/application/state-dir.ts` (`resolveStateDir`).

### `.codemap/index.db` (the index)

The on-disk SQLite database file at `<state-dir>/index.db` (default `<project_root>/.codemap/index.db`). Always accompanied by `index.db-wal` and `index.db-shm` while open (WAL mode). Gitignored by the self-managed `<state-dir>/.gitignore` written by `ensureStateGitignore`.

### `.codemap/.gitignore` / self-healing files

Codemap-managed `.gitignore` inside `<state-dir>/` (blacklist of generated artifacts; tracked sources `recipes/` + `config.*` default to tracked). Reconciled on every codemap boot by `ensureStateGitignore` (`src/application/state-dir.ts`) — read → compare to canonical → write only on drift. **Bumping the canonical body in a future PR IS the migration**: every consumer's project repairs itself on next codemap run. Same self-healing pattern (`ensure*` reconciler, idempotent, drift-detect) governs `<state-dir>/config.json` (`ensureStateConfig` in `src/application/state-config.ts` — prunes unknown keys, sorts keys, never touches user-authored TS/JS configs). Inspired by flowbite-react's `setup-*` shape; expressed in codemap's own conventions per plan §D11.

### changes (`codemap changes`)

Facts about a **change**: everything between the merge base with `--base <ref>` and the working tree, with uncommitted and untracked files. It compares two indexes, the one of the project and the one of the merge base, both with the current settings, and lists **declarations**: what stands at the top level of a file, and the methods of its classes. A constructor belongs to its class, a local function to the function around it.

- **changed**: other code. Comments and blank lines don't count (`only_comments`).
- **moved**: the same name and kind went from one file to another with at least half of its lines. A file that Git calls renamed is the same file.
- **outside the change**: files that don't differ from the merge base. `files_outside_change` counts those that use the declaration, without tests.
- **cognitive complexity**: the highest one of a function in the declaration, which can be a local function or an object method. `now_function` names it. That keeps the position comparable with single functions.
- **possible uses**: places where Codemap can't tell. For a method, calls of that name whose class isn't known, the `possible_calls` of `impact`. For other declarations, files that take the whole module: an `import()` in a callback, or a `z` of `import * as z` that is passed on.
- **nearest test**: the first test file on the walk of `affected` from the declaration's file, for a declaration that no test uses. A test file of the change that reaches the file through imports comes before a nearer one (`in_change`).
- **lost its last use** (`lost_last_use`): an export or file with a use at the merge base and none now, or now only in tests. For an export, a use is a reference outside its declaration or an import that isn't only passed on, also when the code doesn't use it; for a file, an import or re-export of it.

No verdict: the order is a measured one (files outside the change, then difference in lines), and `unknown` lists what wasn't looked at. MCP / HTTP: `changes`. Markdown by default, `--json` / `format: "json"` for every place of use.

### `codemap context`

CLI subcommand emitting a JSON envelope (`ContextEnvelope`) with project metadata, sample markers, recipe catalog, optional intent via `--for "<intent>"`, and non-compact **`start_here`** shortcuts (index summary, intent-ranked recipe cards, budget-capped hub leaders with export signatures). `--include-snippets` adds optional one-line hub-leader snippets (no-op with `--compact`). `--compact` drops `sample_markers` and `start_here`, emitting minified JSON; default mode pretty-prints with 2-space indent. Whitespace-only `--for` values are rejected.

### `--ci` (CLI flag)

CI-aggregate flag on `codemap query` and `codemap audit`. Aliases `--format sarif` + `process.exitCode = 1` on findings (`query`) or delta additions (`audit`). On **`query` only**, also suppresses the no-locatable-rows stderr warning (CI templates would surface it as red noise; the row-set is the gating signal). Mutually exclusive with `--json` (different format aliases) and with `--format <other>` (contradicts the alias); `--ci --format sarif` redundant but accepted. Designed for the GitHub Marketplace Action's headline default (`audit --base ${{ github.base_ref }} --ci`); independently useful for any non-Action CI consumer.

### `codemap validate`

CLI subcommand comparing on-disk SHA-256 against `files.content_hash`. Statuses: `stale | missing | unindexed | rejected` (`rejected` carries optional `reason`: `path escapes project root` | `path escapes via symlink` | `path resolves outside project root`; output `path` keys are always project-relative POSIX paths). Exits `1` on any drift.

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

SHA-256 hex of a canonicalized function **body** AST (not raw source). Normalization (v1): every identifier → `$id`; literals → kind only (`Literal:string`, …); absent returns (`null`, `undefined`, `void 0`, bare `return`) → `Literal:nullish`; template literals walked structurally. Populated for function-shaped symbols (`function`, `method`, `getter`, `setter`) when `body_line_count >= 2`; NULL for trivial one-liners and non-functions. Recipe **`duplicates`** groups rows sharing a hash. Distinct from token-level suffix-array / copy-paste clone detectors — catches rename-insensitive structural twins; may false-positive on shared control-flow skeletons (triage with `snippet`).

### `clone_groups` / `clone_instances` / token-level clone detection / `--with-clones`

Opt-in substrate for copy-paste spans. `clone_token_streams` caches each file's **normalised token stream** (identifiers, literals, operators, statement kinds — whitespace, punctuation and comments dropped) keyed by content hash; `clone_groups` holds one row per repeated run and `clone_instances` one row per occurrence (`file_path`, `line_start`/`line_end`, `token_start`, `token_length`). Detection is a **suffix array** + LCP pass over the concatenated streams, split per file by a unique separator, keeping maximal repeats of at least `clones.minTokens` code tokens (default 40; structure markers do not count) — so a block copied _inside_ a larger function still groups. Recipe **`clones`**; ranking files by duplicated code is **`files-by-duplicated-tokens`**. Toggle: config `clones.enabled` or `--with-clones` (CLI wins, until `clones` changes in the config); default **off**, which means no tokenisation pass and no rows. `meta.clones_enabled` records the state and a change forces a full rebuild. Distinct from **`duplicates`** (`symbols.body_hash`): that hashes whole function bodies and cannot see partial spans; clones compare token runs and can. See [`docs/architecture.md` § Schema](./architecture.md#clone_groups--clone_instances--clone-detection-derived-strict).

### `source_fts` (FTS5 virtual table) / `--with-fts` / opt-in full-text

Opt-in FTS5 virtual table over file content (`tokenize='porter unicode61'`). It stores the whole text of every indexed file, config files too. Always created (near-zero space when empty); populated only when the resolved config has FTS5 enabled (`.codemap/config.ts` `fts5: true` OR `--with-fts` CLI flag at index time; CLI wins until `fts5` changes in the config, logs stderr override). Its rows JOIN with `symbols` and `coverage`, which ripgrep can't do. Toggle change auto-detects via `meta.fts5_enabled` and forces a full rebuild so `source_fts` is consistently populated. Stderr telemetry `[fts5] source_fts populated: <N> files / <X> KB` on first populate. Distinct from `coverage` — `source_fts` is an FTS5 **virtual** table; `coverage` is a regular `STRICT, WITHOUT ROWID` table. Default OFF preserves `.codemap/index.db` size for non-users (~30–50% growth on text-heavy projects).

### `--format mermaid` / `formatMermaid` / `MERMAID_MAX_EDGES`

Output mode rendering `{from, to, label?, kind?}` rows as a Mermaid `flowchart LR` diagram. Sibling of `--format sarif` / `--format annotations` in `application/output-formatters.ts`. **Bounded-input contract** (50-edge ceiling; `MERMAID_MAX_EDGES`) — unbounded inputs reject with a scope-suggestion error naming the recipe + count + scoping knobs (`LIMIT` / `--via` / `WHERE`). Auto-truncation explicitly out of scope (would be a verdict masquerading as output mode, violating the predicate-as-API moat). Recipes / ad-hoc SQL must alias columns to the `{from, to}` shape (e.g. `SELECT from_path AS "from", to_path AS "to" FROM dependencies LIMIT 50`).

### CRAP score / `symbols-by-crap-score` / `coverage_pct`

Change Risk Anti-Patterns score per published formula: `CC² × (1 - coverage_pct/100)³ + CC` where `CC = symbols.complexity` and `coverage_pct` is the symbol's ingested coverage. Bundled recipe **`symbols-by-crap-score`** ranks symbols at or above `min_crap` (default 30). A symbol without measured coverage has no score and is not listed; load coverage with **`codemap ingest-coverage`**. Params `min_complexity` and `max_coverage` (measured percent) narrow the list.

### `coverage` (table)

Statement coverage ingested from Istanbul JSON, LCOV, or V8 runtime (`NODE_V8_COVERAGE=...` directory via `--runtime`) via `codemap ingest-coverage <path>`. Natural-key PK `(file_path, name, line_start)` — intentionally **not** a FK to `symbols.id` because `symbols` re-creates with fresh AUTOINCREMENT ids on every `--full` reindex; the natural-key approach lets coverage rows survive that churn (`coverage` is also intentionally absent from `dropAll()`, joins the `query_baselines` precedent). Columns: `coverage_pct REAL` (`NULL` when `total_statements = 0` — "untested" and "no testable code" are different signals), `hit_statements`, `total_statements`. Orphan rows (file deleted from project) are cleaned by an explicit `DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)` at the end of every ingest. Three meta keys (`coverage_last_ingested_at` / `_path` / `_format`) record freshness — single ingest at a time, so format is meta-level not per-row.

### `codemap ingest-coverage` / Istanbul JSON / LCOV / V8 runtime / static coverage ingestion

`codemap ingest-coverage <path> [--runtime] [--json]` reads a coverage artifact and writes statement-level rows into the `coverage` table. MCP/HTTP twin: **`ingest_coverage`** (`{path, runtime?}`) — confines `path` (and every `coverage-*.json` under `--runtime`) to the project root, refusing anything else before the read; on every transport, a V8 dump's `file://` `script.url` is confined the same way before it is opened (`skipped.outside_root`). Three formats:

- **Istanbul JSON** (`coverage-final.json`) — emitted natively by `c8`, `nyc`, `vitest --coverage --coverage.reporter=json`, `jest --coverage --coverageReporters=json`. Parser reads `statementMap` + `s` (per-statement hit counts).
- **LCOV** (`lcov.info`) — emitted by `bun test --coverage`, `c8 --reporter=lcov`, every legacy stack. Parser tokenises `SF:` / `DA:<line>,<count>` / `end_of_record` records; ignores `TN:` / `FN:` / `BRDA:` / `LF:` / `LH:` (statement coverage only).
- **V8 runtime** (with `--runtime`) — opt-in directory mode reading `NODE_V8_COVERAGE=...` per-process dumps (`coverage-<pid>-<ts>-<seq>.json`). Each script's byte-offset ranges are converted to per-line hit counts (innermost-wins: smaller ranges override the function-as-a-whole count). Skips non-`file://` URLs (Node internals, `evalmachine.<anonymous>`); merges duplicate-URL scripts across dumps. Useful for "delete cold code with stronger evidence" agent flows. **Local-only — SaaS aggregation explicitly out of scope** (different product class).

Format auto-detected from extension (`.json` → istanbul, `.info` → lcov, directory → probe both, error if ambiguous); `--runtime` opts into V8 directory mode. Each statement counts for the innermost **function or method** that contains its first line; a statement outside every function counts for the file's `<module>` row (`line_start` 0), so a file's rows add up to the report's totals. The statement that creates a function (`const f = () => {}`) counts for the code around it: Istanbul gives its columns, and for LCOV, which has lines only, a function that `FNDA` reports as never called gets no covered lines. Three bundled recipes consume the table at first-class agent surface (no agent ever has to hand-compose the JOIN):

- `exported-functions-without-callers` — exported functions with no found callers and no measured coverage above zero; **`coverage_pct`** is the measured value or null, **`is_entry_file`** marks files that something loads without an import.
- `files-by-coverage` — files ranked ascending by statement coverage (replaces a deferred `file_coverage` rollup table; aggregates the symbol-level table via index-bounded `GROUP BY`).
- `exports-by-coverage` — exported functions ordered by measured coverage, lowest first (`coverage_pct` null when the report has no row for the function).

Engine: `application/coverage-engine.ts` — pure `upsertCoverageRows({db, projectRoot, rows, format, sourcePath})` core consumed by `ingestIstanbul`, `ingestLcov`, and `ingestV8`. Transport orchestration (path resolution, artifact I/O, V8 directory merge) lives in `application/ingest-coverage-run.ts` (`runIngestCoverageOnDb`), shared by CLI, MCP `ingest_coverage`, and HTTP.

### `content_hash`

Column on the `files` table. Lowercase SHA-256 hex of file bytes computed by `src/hash.ts`. Drives incremental staleness detection (`getChangedFiles`) and powers the `codemap validate` CLI.

### `ContextEnvelope`

TS shape for the JSON emitted by `codemap context`. Stable contract; agents can key off field names. Non-compact payloads include **`start_here`**: inline **`index_summary`**, intent-ranked recipe cards (`tool: "query_recipe"`), and **`hub_leaders`** (budget-capped top fan-in files with exported-symbol signatures; optional **`snippet`** / **`stale`** / **`missing`** when CLI `--include-snippets` or MCP/HTTP `include_snippets: true`). **`start_here.classified_as`** is `"default"` when no user intent was supplied.

### covering index

A SQLite index that includes every column needed by a query, so SQLite reads everything from the index B-tree without touching the main table. The query plan shows `USING COVERING INDEX`. Used heavily for AI agent query patterns — e.g. `idx_symbols_name_covering` for `codemap show` equality lookups. See [architecture § Covering indexes](./architecture.md#covering-indexes).

### `css_classes` (table)

CSS class names from selectors (no leading `.`). `is_module = 1` for `.module.css` files. See `CssClassRow`.

### `css_keyframes` (table)

`@keyframes <name>` declarations. See `CssKeyframeRow`.

### `css_variables` (table)

CSS custom properties (`--token: value`). `scope` is `:root`, `@theme` (Tailwind v4), or the selector text. See `CssVariableRow`.

---

## D

### `decorators` (table)

One row per `@decorator` site on classes, methods, properties, accessors or parameters. `target_symbol_id` links to `symbols(id)` post-insert when resolvable. Powers `find-decorator-usage`.

### decision surface / `signal_id` / `evidence_hash`

The verifiable-citation artifact `codemap query --surface <file>` writes (spec [#324](https://github.com/stainless-code/codemap/issues/324)). One JSON document: `version`, `recipe` (`id`, verbatim `sql`, declared `identity`), normalised `params`, the declared `param_order` the SQL's `?` placeholders bound in, the `index` revision, and `rows`. Each row carries a stable `signal_id` (`sig_` + 32 hex of `sha256(recipe key, params, row_key)` — positions, `row_limit` and `group_limit` are excluded, so line shifts and longer lists keep the id), an `evidence_hash` (`sha256` of the row's cited columns plus every referenced file's `content_hash` — an edit or a move changes it), its `row_key`, the row itself, and the files it cites. Written atomically, byte-identical on an unchanged index. Canonical prose: [architecture.md § Decision surface](./architecture.md#decision-surface-signal-ids-and-evidence-hashes).

### DDL

Data Definition Language — the `CREATE TABLE` / `CREATE INDEX` strings in `src/db.ts`. Distinct from **schema** (the conceptual structure) and from **`SCHEMA_VERSION`** (the integer that triggers auto-rebuild on mismatch).

### declared package / mention (`declared_packages`, `package_mentions`)

A **declared package** is an entry of `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies` in a `package.json`. A **mention** is the first place where a script or a config file names it: by its name, by one of its commands (`tsc` of `typescript`), or in the short form that its tool allows (`react` for `eslint-plugin-react`). An import is not a mention; the view `package_imports` has those. A use counts for the nearest `package.json` above it that declares the package. See [architecture.md § `declared_packages`](./architecture.md#declared_packages--the-packages-that-each-packagejson-declares-strict-without-rowid).

### `dependencies` (table)

Resolved file-to-file edges derived from `imports.resolved_path`, `exports.re_export_resolved_path`, and resolved literal dynamic `import()` rows (`kind = 'dynamic'`). Composite primary key `(from_path, to_path)`; static edges are inserted first and win collisions. Self-edges and unresolved imports are excluded. `STRICT, WITHOUT ROWID`. See `DependencyRow`.

### `DependencyRow`

TS shape for one row of the `dependencies` table.

### `dynamic_imports` (table)

One row per `import()` expression. `source_kind` is `literal` / `template` / `expression`; `resolved_path` filled when literal and resolvable. Resolved literals also insert a `dependencies` edge with `kind = 'dynamic'`. `in_async_fn` flags dynamic imports inside async functions. Powers `find-dynamic-imports`.

---

## E

### `evented_calls` (table)

Statically resolvable EventEmitter dispatch substrate: one row per `on` / `addListener` / `once` / `prependListener` registration or `emit` site. `receiver` is the flattened callee path (`bus`, `this.events`); `receiver_key` is its scope-qualified identity (declaring scope / enclosing class) and `receiver_import` the imported binding name when the receiver root _is_ a module import; `event_name` is a resolved string literal or `const` initializer visible from the call site's scope; `handler_name` / `handler_kind` identify the registration handler (`identifier` vs `inline`). Dynamic event names, member-expression handlers, unresolved handler identifiers, and non-path receivers are not recorded. Joins into heuristic `calls` rows under `synthesis.heuristicCalls` — see [the calls schema and synthesis rules](./architecture.md#calls--function-scoped-call-edges-one-row-per-call-strict).

### entry file / `entryFiles` (config) / `framework_entry_files` (view)

A file that something loads without an import. Codemap knows some by built-in rules, such as `app/**/page.tsx`; a project names its own with globs in `entryFiles`. The view `framework_entry_files` holds both, with `rule` = `built-in` or `setting`; the dead-code recipes show it as `is_entry_file` and `entry_rule`. Not a **package entry**: that is a file that a `package.json` names (`package_entries`). See [architecture.md § `entry_file_globs`](./architecture.md#entry_file_globs--entry-files-of-the-project-config-derived-strict-without-rowid).

### existence test

The 4-criterion gate for whether a doc earns its place — see [README § Existence test](./README.md#existence-test-apply-on-every-doc-touching-pr). Forces deletion of stale docs.

### `exports` (table)

Named, default, and re-exports. `kind` is `value` / `type` / `re-export`; `re_export_source` holds the literal module specifier. `re_export_resolved_path` holds the indexed target selected by the configured resolver. Dependency edges, re-export chains, and bindings use this target. `re_export_imported_name` holds the source-side name for a named re-export or local export alias, including the local name of a named default declaration. See `ExportRow`.

### `ExportRow`

TS shape for one row of the `exports` table.

---

## F

### fan-in

Number of edges _into_ a file in the `dependencies` table — `COUNT(*) FROM dependencies WHERE to_path = ?`. Surfaces as the `fan-in` recipe (top files by inbound edges, i.e. **hubs**). **Not a dead-code detector:** N-file packs with sibling imports can all have non-zero fan-in yet be unreachable from a real entry point ([#633](https://github.com/stainless-code/codemap/issues/633)).

### fan-out

Number of edges _out of_ a file — `COUNT(*) FROM dependencies WHERE from_path = ?`. Surfaces as the `fan-out` recipe.

### `file_churn` (table)

Per-file git churn metrics refreshed on **every index pass** (incremental scoped recompute; idle HEAD cache). Git via `ingestFileChurnFromGit`; non-git via **`codemap ingest-churn`** or config **`churn.file`** (skips git when `churn.file` is set). MCP/HTTP twin: **`ingest_churn`** (`{path}`) — confines `path` to the project root, refusing anything else before the read. **`weighted_commits`** halves a commit's weight every `churn.halfLifeDays` (default 90), counted in whole days (UTC) back from the day of HEAD's commit, never from the day of the run: the same commit and settings give the same numbers. Rows from `churn.file` and `ingest-churn` are taken as they are. Config: `churn.halfLifeDays`, `churn.since` / `--churn-since`. Column **`churn_trend`**: `accelerating` \| `stable` \| `cooling` when enough history exists. Column **`source`** records per-row provenance: `git` / `config` / `manual`. One rule: **derived rows win per path, manual rows fill only gaps** — a derived refresh deletes only `source <> 'manual'`, inserts its own rows with `INSERT OR REPLACE`, then copies preserved rows from **`file_churn_ingest`** (user data, absent from `dropAll()`) with `INSERT OR IGNORE` tagged `manual` for indexed paths no derived writer covered. So a tracked path switches to Git's value, an untracked file in a Git repo keeps the hand-ingested value across `--full` / `SCHEMA_VERSION` rebuilds and failed `git log` passes, a full refresh in a checkout that is no longer a Git repository clears the stale `source = 'git'` rows it could never reproduce, and `codemap ingest-churn` replaces the preserved set, deletes only manual rows and gap-fills so updated values apply immediately — storing rows for paths the index does not currently list and reporting how many are `shadowed` by a derived row (#380). Derived and config rows are cleared only on a full refresh. Powers **`churn-complexity`** (file or symbol grain, normalized score) — distinct from outcome alias **`most-imported`** → `fan-in`. Empty table → `context` **`churn_hint`** on `start_here`.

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

A user-configured recipe or read-only SQL query with a maximum allowed row count and a level. It counts all rows, also where the recipe shows only the first ones by default; `warnings` has the messages of `query` for the same recipe or SQL, and says when a limit in the gate's own `params` cuts rows. `codemap gate` builds or refreshes the index like `codemap query`; `--no-auto-index` or config `autoIndex: false` skips the refresh but runs the same refresh check (including uncommitted edits), warns on stderr when the index is stale, and returns the verdict. A missing index under opt-out is refused with `codemap gate: no index …` naming the config key when `autoIndex: false` is the reason; `--list`, an empty gate list, and a scoped gate without `--base` run before any index work. A failed refresh exits `1` with the reason and no verdict. MCP/HTTP/API behave the same; API `gate()` accepts `{ noAutoIndex: true }` and returns `index_freshness` on the JSON envelope only when indexing ran or the index was stale (formatted strings stay plain). An exceeded `error` gate fails CI. With `--base`, the gates, project recipes and all other settings come from the merge base; `changes` in the answer says what the change does to them. Every gate row carries `signal_id` and `evidence_hash`, equal to what `codemap query --surface` gives for the same recipe or SQL, params, and row, so the id in gate output can be checked with `verify` against a surface for that query. The surface has to be made before the cited files change, or hold the gate row's `evidence_hash`. SARIF carries both in `partialFingerprints`; annotations and markdown list each finding's `signal_id`.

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

Symbol or file blast-radius walker. CLI: `codemap impact <target> [--in <path>] [--direction up|down|both] [--depth N] [--via dependencies|calls|imports|all] [--limit N] [--summary] [--json]`. MCP: `impact` tool (`in` arg). HTTP: `POST /tool/impact`. Replaces hand-composed `WITH RECURSIVE` queries that agents struggle to write reliably. Walks compatible graphs based on resolved target kind: **symbol** targets walk `calls`. A caller is a function in one file (or a file's top level, `<module>`), so callers that share a name are separate matches, also within one file, and each is followed on its own. `line_start` is the line of the definition; downwards it is left out when `file_path`, the file of the call, is not the file of the definition. A call leads to the definition it resolves to, whatever name it is written under; an unresolved one leads to any definition of the name in the first step up from an unscoped target. Further out, and with `--in`, when several files define the name it leads to the definition in its own file, unless it is an import codemap can't follow. Such an import is matched by the name as written, so a caller that renames it (`import { wrap as w }`, then `w()`) is not found. A name that is imported or required from a library, and in a test file a global of the test framework (`describe`, `expect`) that the project doesn't declare for all files, leads to nothing in the project, in both directions; only when the project has nothing with that name are its callers listed by name. Upwards, a call to a parameter or constant that goes no further downwards is no caller either. A method of an object leads on to the function that creates the object (`edge: 'created_by'`, downwards `'creates'`); by name it is found in its own file only, or from anywhere when it is the target. Downwards, a call to a parameter, or to a constant of the calling file, is listed and goes no further (`next()`, `cb()`), unless something says what it holds: a `require` or `import()` on its line, a function or class of that name in the file, or, for a constant, an import of that name (a namespace import or an `import()` elsewhere counts for every name of its module, and for a destructured name any import of a module does). A method of that name says nothing. A parameter stands for no import, except the one of an `import()` callback. A bare call of a whole module (`import * as ns`, `const x = require(…)`, `import x = require(…)`) leads to the function of its `export =`. A destructured name (`const { save } = store`) also goes on when one function in the project has it A method that overrides a base method or implements an interface member is also reached by calls to that member: `edge: 'called_via_base'`, because such a call may run another class; `via_base` names those members. `possible_calls` (`{name: '*.save', count}`) counts calls of the same member name whose class is unknown; **file** targets walk `dependencies` + `imports` (`resolved_path` only). **Homonym symbols:** unscoped walks cover every definition; `--in` / MCP `in` disambiguates via show-engine prefix/exact rules — mismatch → empty `matches` + `skipped_scope`. Mismatched explicit `--via` choices land in `skipped_backends` instead of failing. The walk is breadth-first and visits each node once, at its shortest depth, so cycles end by themselves; bounded by `--depth` (default 3, 0 = unbounded but still limit-capped) and `--limit` (default 500). Result envelope: `{target, direction, via, depth_limit, matches: [{depth, direction, edge, kind, name?, file_path, line_start?}], summary: {nodes, max_depth_reached, by_kind, terminated_by: 'depth'|'limit'|'exhausted'}, skipped_backends?, skipped_scope?, via_base?, possible_calls?}`. `--summary` trims `matches` for cheap CI gate consumption (`jq '.summary.nodes'`) but preserves the count. Pure transport-agnostic engine in `application/impact-engine.ts`; CLI / MCP / HTTP all dispatch the same `findImpact` function. `sarif` / `annotations` formats not supported (impact rows are graph traversals, not findings).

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

### `jsdoc_tags` (table)

Structured JSDoc tags parsed from `symbols.doc_comment` — one row per tag per symbol (`@param`, `@throws`, `@returns`, …). FK `symbol_id` → `symbols(id)`.

### `jsx_attributes` (table)

One row per JSX attribute on a `jsx_elements` row. `value_kind` in `{string, expression, boolean, spread, element}`. Join parent via `element_id`.

### `jsx_elements` (table)

One row per JSX element or fragment in `.tsx`/`.jsx` files and in `.js`/`.mjs`/`.cjs` files that use JSX. `parent_element_id` linked in a per-file post-insert pass. `is_fragment = 1` for `<>…</>`. `component_name` is the tag as written (`Sidebar.Tab`, `motion.div`). Powers `find-jsx-usages`.

---

## L

### language adapter

A `LanguageAdapter` registered in `src/adapters/builtin.ts` that maps file extensions to a parser (`parse(ctx) → ParsedFilePayload`). Currently three built-ins: `builtin.ts-js` (oxc), `builtin.css` (lightningcss), `builtin.text` (markers-only). Future community adapters can register additional ones.

### `last_indexed_commit`

`meta` key holding the HEAD SHA at the end of the previous successful index run. Used by `getChangedFiles` to compute the changed set.

### lightningcss

Rust-based CSS parser (NAPI bindings). Codemap's `src/css-parser.ts` uses its visitor pattern to extract custom properties, classes, keyframes, and `@import` sources. Not a preprocessor — Sass / Less / SCSS are out of scope.

---

## M

### `codemap mcp` / MCP server

Stdio MCP (Model Context Protocol) server exposing codemap's structural-query surface to agent hosts (Claude Code, Cursor, Codex, generic MCP clients) as JSON-RPC tools — eliminates the bash round-trip on every agent invocation. **25 tools:** `query`, `query_batch`, `query_recipe`, `audit`, `gate`, `save_baseline`, `list_baselines`, `drop_baseline`, `context`, `validate`, `show`, `snippet`, `impact`, `changes`, `affected`, `trace`, `explore`, `node`, `apply`, `apply_rows`, `apply_diff_input`, `ingest_coverage`, `ingest_churn`, `decision_surface`, `verify`. Each has a CLI twin with the same JSON payload except transport-only MCP resources (`codemap://mcp-instructions`, initialize `instructions`). Subset via **`CODEMAP_MCP_TOOLS`** ([agents.md § MCP tool allowlist](./agents.md#mcp-tool-allowlist)). **Resources:** `codemap://schema`, `codemap://skill` (topic index), `codemap://skill/<topic>` (one per topic, listed by the server), `codemap://skill/full`, `codemap://rule`, `codemap://mcp-instructions`, `codemap://recipes`, `codemap://recipes/{id}`, `codemap://files/{path}`, `codemap://symbols/{name}`. Resource freshness is split by contract: schema / skill resources / rule / mcp-instructions are lazy-cached per server process; recipes, files, and symbols are live read-per-call so inline recency fields and index mutations under `--watch` don't freeze at first read. HTTP's `GET /resources/{encoded-uri}` uses the same resource handler. **Baseline tools** (`save_baseline`, `list_baselines`, `drop_baseline`) mirror `query --save-baseline` / `--baselines` / `--drop-baseline`; **`query` / `query_recipe`** also accept optional `baseline` for one-shot row diff vs saved snapshots (same envelope as CLI `query --baseline`). **CLI twins:** `query batch`, `trace`, `explore`, `node`, `file`, `schema`, `symbols`, `context --include-snippets`, `ingest-coverage`. Tool input/output keys are snake_case on MCP/HTTP — Codemap's convention; CLI stays kebab. Output shape matches each tool's CLI JSON payload; MCP wraps payloads in `{content: [{type: "text", text: …}]}`. Bootstrap once at server boot; tool handlers (in `application/tool-handlers.ts`) and resource handlers (in `application/resource-handlers.ts`) are pure transport-agnostic — the same handlers serve `codemap serve` (HTTP) via `POST /tool/{name}` and `GET /resources/{encoded-uri}`. **Session lifecycle:** exits on client disconnect (stdin EOF, stdout broken pipe, parent process exit, SIGINT/SIGTERM) via `session-lifecycle.ts`; **no idle timeout** — the process stays up while the pipe is open even without tool calls (see [§ Session lifecycle](./architecture.md#cli-usage)). With `--watch`, the watcher starts before connect and drains on exit. Implementation: `src/cli/cmd-mcp.ts` (CLI shell) + `src/application/mcp-server.ts` (engine). See [`architecture.md` § MCP wiring](./architecture.md#cli-usage).

### `query_batch`

MCP/HTTP tool and **`codemap query batch`** (`--stdin` / `--file`, optional `--summary` / `--no-summary`, `--changed-since`, `--group-by`, `--compact`) — runs N read-only SQL statements in one round-trip. Items are `string | {sql, summary?, changed_since?, group_by?}`: bare strings inherit batch-wide flag defaults; object form overrides on a per-key basis. Output is an N-element array; per-element shape mirrors single-`query`'s output for that statement's effective flag set. Per-statement errors are isolated (failed statement returns `{error}` in its slot; siblings still execute). Distinct from making `query` accept `;`-delimited batches (rejected — would need a SQL tokenizer and would diverge `query`'s output shape from its CLI counterpart). SQL-only (no `recipe` polymorphism); `query_recipe_batch` is an additive future change if a real consumer asks.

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

Every identifier USE per [R.11], column-precise per [R.6]. `kind` in `{value, type, jsx, member}` and names the lookup space TypeScript resolves the identifier in: the root of an `interface … extends` or a `class … implements` entity name is `type`, a class `extends` root and a `typeof` operand (including `typeof import("pkg").X`) are `value`. `is_write` distinguishes reads from writes, also of a property (`o.x = 1`), per [R.13]; `scope_local_id` joins `scopes` in the same file. Native HTML JSX tags, attribute names, and long-hand object-literal keys are NOT emitted (they're not bindings). `kind='member'` rows DO emit for non-computed property access — they're skipped by the bindings resolver but available for consumers that want member-name positions.

### `runtime_markers` (table)

Operational signals worth auditing: `console.*` calls, `debugger` statements, `throw` statements, `process.env.X` accesses. `kind` in `{console, debugger, throw, process-env}`; `detail` carries the qualifier (method name, env-var name, truncated throw expression). Powers `find-console-calls` + `env-var-audit` recipes.

### `pr-comment` (CLI verb)

Markdown PR-summary renderer. `codemap pr-comment <input>` (or `-` for stdin) reads a `codemap audit --json` envelope or a `codemap query --format sarif` doc and emits a markdown comment suitable for `gh pr comment <PR> -F -`. Auto-detects shape via `runs[]` (SARIF) vs `deltas` (audit); `--shape audit|sarif` overrides. Audit-mode groups by delta with collapsed `<details>` for added + removed rows; SARIF-mode groups by `ruleId`. Lists >50 entries collapse to `… and N more` with the command that lists all, and shorter ones when the comment would exceed GitHub's 65,536 characters. `--json` envelope `{markdown, findings_count, kind}` is the structured form action.yml consumers read. Targets the surfaces SARIF → Code Scanning doesn't cover (private repos without GHAS, aggregate audit deltas without `file:line` anchors, bot-context seeding). v1.0 ships the (b) summary-comment shape; (c) inline-review comments deferred per Q4 of [`plans/github-marketplace-action.md`](./plans/github-marketplace-action.md). Engine: `application/pr-comment-engine.ts` (pure transport-agnostic).

### pointer file

A managed root-level file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.github/copilot-instructions.md`) with a `<!-- codemap-pointer:begin -->` / `<!-- codemap-pointer:end -->` section. Written by `codemap agents init`. See [agents.md § Pointer files](./agents.md#pointer-files).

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

Run via `codemap query --recipe <id>` (alias `-r`). Project recipes win on id collision with bundled ones (entries carry `shadows: true` in the catalog so agents reading `codemap://recipes` at session start see when a recipe behaves differently from the documented bundled version). `actions` (kebab-case verb + description, sent once per answer) live in YAML frontmatter on each `<id>.md` — uniform between bundled and project. Load-time validation rejects empty SQL and DML / DDL keywords; runtime `PRAGMA query_only=1` on `queryRows`, `executeQuery`, and `printQueryResult` (ad-hoc CLI SQL) is the parser-proof backstop. Distinct from an ad-hoc **query** (any SQL string the agent composes itself; ad-hoc SQL never carries actions).

### `recipe shadows`

Boolean flag on a project-local recipe entry that has the same `id` as a bundled recipe — `shadows: true` means "this project recipe overrides what the bundled version would have done." Surfaces in `recipes --json`, `codemap://recipes`, and `codemap://recipes/{id}` so agents can see overrides without parsing per-execution responses (per-execution shape stays unchanged for plan § 4 uniformity). Silent at runtime — the agent-facing skill prompt is the channel that tells agents to check the flag at session start.

### `recipe_recency` (table) / recipe recency / `recipeRecency: false`

Per-recipe `last_run_at` (epoch ms) + `run_count` for agent-host ranking — surfaces inline on every `recipes --json` entry and the matching `codemap://recipes` / `codemap://recipes/{id}` resources (live read every call; the resource cache was dropped to avoid freezing recency at first-read for the server-process lifetime). Counts only successful recipe runs; failed runs / param-validation rejections / SQL errors don't write. Default ON; opt-out via `.codemap/config` `recipeRecency: false` (short-circuits before any DB write — no rows ever land). 90-day rolling window enforced eagerly on the write path (single transactional `DELETE` + `INSERT … ON CONFLICT` inside `recordRecipeRun`); reads filter at SELECT, never mutate. Local-only — no upload primitive (resists telemetry-creep PRs by construction). Write paths — `handleQueryRecipe`, `handleAffected`, `handleTrace`, `handleExplore`, and `handleNode` in `application/tool-handlers.ts` (MCP + HTTP) and `runQueryCmd` in `cli/cmd-query.ts` + `runAffectedCmd` in `cli/cmd-affected.ts` (CLI) — each calls `tryRecordRecipeRun` (the failure-isolated wrapper around `recordRecipeRun`) from `application/recipe-recency.ts`. Failure-isolated: a recency-write throw NEVER blocks the recipe response (warning to stderr unless `quiet`). Schema: see [architecture.md § `recipe_recency`](./architecture.md#recipe_recency--per-recipe-last-run--run-count-user-data-strict-without-rowid).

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

### row identity

The projection of a query row onto its identity columns, serialized as `row_key` with `codemap query --json --with-row-keys`. Recipes can declare the columns in frontmatter with `identity:`; without it, a recipe with a `measure:` block uses its `path` and `name` columns. For all other rows, the default skips line and column positions and integer values in columns named `id` or ending in `_id` (case-insensitive). Multiple rows can share a key by design. For per-occurrence keys, declare an `identity` that uses stable columns to distinguish each occurrence. The introduced gate scope uses these keys as a multiset. Each base occurrence matches one head occurrence with the same key. Any excess head rows count as introduced.

## S

### `scopes` (table) / scope tracker

Lexical scope graph per [R.11]. Composite PK `(file_path, local_id)` with module scope at `local_id = 0` and nested scopes incrementing. Kinds: `module / function / arrow / class / method / interface / type-alias / namespace / for / catch`. `parent_local_id` walks the chain. Anonymous scopes (callbacks, catch, for, class expressions) get owner*symbol_name=NULL; the tracker (`createScopeTracker`) emits `$anon*<localId>`segments in`scopeStr`so sibling anons don't collide on`calls.caller_scope`. Foundation for bindings resolution.

### schema

Conceptually, the structure of the SQLite database — every table, column, constraint, and index. Defined by **DDL** in `src/db.ts`. Versioned by **`SCHEMA_VERSION`**. Documented in [architecture § Schema](./architecture.md#schema).

### `SCHEMA_VERSION`

Integer constant in `src/db.ts`. Bumped only for rebuild-forcing DDL changes; additive tables / columns / indexes can land through `CREATE ... IF NOT EXISTS` without a version bump. `createSchema()` reads `meta.schema_version` and triggers a full rebuild on mismatch.

### Session lifecycle

Long-running transport shutdown rules in `src/application/session-lifecycle.ts`. **MCP:** `createStdioDisconnectMonitor` exits `codemap mcp` on client disconnect (stdin EOF, stdout `EPIPE`, boot parent PID gone, SIGINT/SIGTERM). **No idle timeout** — the process stays up while stdio is open even without tool calls; IDE hosts do not respawn MCP mid-session. **HTTP:** the first request other than `GET /health` starts the watcher (`createManagedWatchSession`), which stays open until the server stops. See [architecture.md § Session lifecycle wiring](./architecture.md#session-lifecycle-wiring).

### show

`codemap show <name>` — one-step lookup that returns metadata (`file_path:line_start-line_end` + `signature` + `kind`) for symbol(s). **Fast tier (equality index):** positional `<name>` or lone `name:Token` with no `%` wildcard and no other query fields — same rows as exact `<name>`. **Slow tier:** `name:` with `%` as wildcard (`_` is an ordinary character), multi-field `--query`, or free text (`name LIKE` / `source_fts` with `--with-fts` or `fts5: true`). **Exact mode flags:** `--kind`, `--in` (positional only). `--print-sql` prints Moat-A equivalent SQL. Output: `{matches, disambiguation?, warning?}` (`warning` when FTS was requested but `source_fts` is empty). MCP: `show` with `{name}` or `{query, with_fts?}`. Distinct from **snippet** (adds source text) and from hand-composed `query` SQL. See [`architecture.md` § Show / snippet wiring](./architecture.md#cli-usage).

### snippet

`codemap snippet <name>` — same fast/slow lookup tiers as **show** (`<name>` + `--kind` / `--in`, or `--query` + `--with-fts`), but each match also carries `source` (file lines from disk at `line_start..line_end`), `stale` (true when content_hash drifted since last index), and `missing` (true when file is gone). Envelope: `{matches, disambiguation?, warning?}` with the same additive fields on each row. Stale-file behavior: `source` is always returned when the file exists; `stale: true` appears only when the index could not be refreshed first (automatic indexing off, or an edit during the call). MCP: `snippet` with `{name}` or `{query, with_fts?}`. See [`architecture.md` § Show / snippet wiring](./architecture.md#cli-usage).

### `suppressions` (table) / `// codemap-ignore-next-line` / `// codemap-ignore-file`

Opt-in substrate. Markers parser recognises `// codemap-ignore-next-line <recipe-id>` and `// codemap-ignore-file <recipe-id>` directives (also `#`, `--`, `<!--`, `/*` leaders for non-JS files) and writes to `suppressions(file_path, line_number, recipe_id)`. Two scopes encoded by `line_number`: positive integer = next-line (the directive sits one line above; `line_number` points at the suppressed line), `0` = file scope. Recipe authors opt in by `LEFT JOIN suppressions s ON s.file_path = … AND s.recipe_id = '<id>' AND (s.line_number = 0 OR s.line_number = <row's line>) WHERE s.id IS NULL`; ad-hoc SQL is unaffected. **Stays consistent with the "no opinionated rule engine" Floor** — no severity, no suppression-by-default, no universal-honor; the suppression is consumer-chosen substrate. The leader regex requires the directive to start a line (modulo whitespace) so it never matches inside string literals — both this clone's tests and recipe `.md` examples use the directive in prose without polluting the index. Bundled recipes that opt in: `exported-functions-without-callers` (next-line + file), `unimported-exports` (file scope only — exports table has no `line_number` column).

### `codemap watch` / watch mode

Long-running process that subscribes to filesystem changes (one system watch for the whole tree on macOS and Windows, [chokidar v5](https://github.com/paulmillr/chokidar) elsewhere) and re-indexes only the changed files via `runCodemapIndex({mode: 'files'})`. Eliminates the "is the index stale?" friction every CLI / MCP / HTTP query rides on today: agents in long sessions or multi-step refactors can `query` immediately after editing without remembering to reindex. Debounced (default 250 ms) so a burst — `git checkout`, `npm install`, multi-file save — collapses to one reindex call. Filters event paths the same way the indexer does (what `include` matches + project-local recipes; skips `node_modules`, `.git`, `dist`, etc.). SIGINT / SIGTERM drains pending edits before exit. Three shapes:

- **Standalone**: `codemap watch` — foreground process; logs `reindex N file(s) in Mms` per batch unless `--quiet`.
- **Combined with MCP**: `codemap mcp` — boots stdio MCP server + watcher in one process by default since 2026-05; agents never hit a stale index. Pass `--no-watch` to disable. Watcher starts right after MCP connect; stops on client disconnect (not on idle silence — see [§ Session lifecycle](./architecture.md#session-lifecycle-wiring)).
- **Combined with HTTP**: `codemap serve` — boots HTTP server + watcher by default; CI scripts / IDE plugins read live data. Pass `--no-watch` to disable. Watcher starts on the first request other than `GET /health` and stays open until the server stops.

`CODEMAP_WATCH=0` (or `"false"`) is the env-shortcut for opting out of the default-ON watcher on `codemap mcp` / `codemap serve` — useful for IDE / CI launches that can't easily edit the spawn command. `CODEMAP_WATCH=1` turns the watcher on where codemap would leave it off, such as WSL `/mnt/*` mounts. When watch is active, the audit tool's incremental-index prelude becomes a no-op on both transports (the watcher already keeps the index fresh — saves the per-request reindex cost on every `mcp audit` and every `POST /tool/audit`). Implementation: `src/cli/cmd-watch.ts` (CLI shell) + `src/application/watcher.ts` (engine — pure debouncer; injectable backend) + `src/application/native-watch-backend.ts`. See [`architecture.md` § Watch wiring](./architecture.md#cli-usage).

### `codemap serve` / HTTP server

Long-running HTTP server exposing the same tool taxonomy as `codemap mcp` over `POST /tool/{name}` for non-MCP consumers (CI scripts, simple `curl`, IDE plugins that don't speak MCP). Default bind **`127.0.0.1:7878`** (loopback only — refuse `0.0.0.0` unless explicitly opted in via `--host 0.0.0.0`; any **`127.0.0.0/8`** address counts as loopback for the token rule); `--token <secret>` is optional on loopback binds and **required** on non-loopback binds — when set, every request needs `Authorization: Bearer <secret>`. HTTP returns each tool's native JSON payload directly (NOT MCP's `{content: [...]}` wrapper); `query` / `query_recipe` match `codemap query --json` row arrays unless `summary` / `group_by` reshape the envelope, or `baseline` returns a diff envelope (incompatible with non-`json` `format` / `group_by`; save/list/drop remain separate tools); parity twins (`query batch`, `trace`, `explore`, `node`, `file`, `schema`, `symbols`, `context`, `ingest-coverage`, `ingest-churn`) always emit JSON on CLI without `--json`; other tools match their CLI `--json` payloads when that flag is set; `format: "sarif"` payloads ship as `application/sarif+json`, `format: "annotations"` / `"mermaid"` / `"diff"` / `"badge"` (markdown) as `text/plain; charset=utf-8`, `format: "diff-json"` / `"codeclimate"` / `"badge"` + `badge_style: "json"` as `application/json; charset=utf-8`. Routes: `POST /tool/{name}` (every MCP tool), `GET /resources/{encoded-uri}` (resource handler for `codemap://recipes`, `codemap://recipes/{id}`, `codemap://schema`, `codemap://skill`, `codemap://skill/<topic>`, `codemap://skill/full`, `codemap://rule`, `codemap://mcp-instructions`, `codemap://files/{path}`, and `codemap://symbols/{name}`), `GET /health` (auth-exempt liveness probe — does not start the watcher), `GET /tools` / `GET /resources` (catalogs). With `--watch`, chokidar is started by the first request other than `GET /health` and kept open until the server stops. Pure transport — same `tool-handlers.ts` / `resource-handlers.ts` MCP uses; no engine duplication. Errors → `{"error": "..."}` with HTTP status 400 / 401 / 403 / 404 / 500 / 503. SIGINT / SIGTERM → graceful drain. Every response carries `X-Codemap-Version: <semver>`. **CSRF + DNS-rebinding guard:** every request (including auth-exempt `/health`) is evaluated against `Sec-Fetch-Site` / `Origin` / `Host` when present — modern browsers send `Sec-Fetch-Site` and `Origin` on cross-origin fetches (header presence varies by request type, browser, and privacy settings), so the guard rejects browser-driven cross-origin requests like a malicious local webpage `fetch`-ing `http://127.0.0.1:7878/tool/save_baseline` to mutate `.codemap/index.db`. `Host` mismatch on a loopback bind blocks DNS rebinding (an attacker resolving `evil.com` to `127.0.0.1` post-load). Non-browser clients (curl, fetch from Node, MCP hosts, CI scripts) typically omit these headers and pass through. Implementation: `src/cli/cmd-serve.ts` (CLI shell) + `src/application/http-server.ts` (transport). See [`architecture.md` § HTTP wiring](./architecture.md#cli-usage).

### Code Climate format (`codeclimate`)

GitLab [Code Quality](https://docs.gitlab.com/ee/ci/testing/code_quality.html) JSON array emitted by `codemap query --format codeclimate` (MCP/HTTP: `format: "codeclimate"`). One object per locatable row (`file_path` / `path` / `to_path` / `from_path` + optional `line_start`); flat `severity: "minor"` in v1; `location.lines.begin` defaults to `1` without `line_start`; stable SHA-256 fingerprints (recipe + path + line + check name + row message) for GitLab dedup. Aggregate recipes emit `[]` + stderr warning. Incompatible with `--summary` / `--group-by` / baseline.

### Badge format (`badge`)

The number of rows, for a README or CI log. CLI: `codemap query --format badge` prints `codemap: N found`, or `codemap: not measured` when the index lacks what the query needs. `--badge-style json` prints what a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge) reads (`{schemaVersion, label, message, color}`) plus `count`, `null` when not measured. The colour doesn't judge: blue, or light grey when not measured. MCP/HTTP: `format: "badge"` + optional `badge_style`.

### SARIF

[SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html) — Static Analysis Results Interchange Format. JSON envelope GitHub Code Scanning consumes natively. Codemap emits SARIF via `codemap query --format sarif` (or `format: "sarif"` on the MCP `query` / `query_recipe` tools). Rule id is `codemap.<recipe-id>` for `--recipe`; `codemap.adhoc` for ad-hoc SQL. Location columns auto-detected (`file_path` / `path` / `to_path` / `from_path` priority; `line_start` + optional `line_end` for region). Aggregate recipes (`index-summary`) emit `results: []` + a stderr warning. Incompatible with `--summary` / `--group-by` / baseline (different output shapes). Default `result.level` is `"note"`; per-recipe override deferred to v1.x. See [`architecture.md` § Output formatters](./architecture.md#cli-usage).

### skill

A `.agents/skills/<name>/SKILL.md` file with YAML frontmatter. Longer than a rule; describes a complete agent workflow. Distinct from a **rule** (shorter, normative). The bundled codemap skill is served in layers: `codemap skill` / `codemap://skill` print a **topic index** (one line per topic saying when to reach for it and how to fetch it), `codemap skill <topic>` / `codemap://skill/<topic>` print one topic, and `codemap skill --full` / `codemap://skill/full` print the complete document. How topics are assembled: [`agents.md` § Section assembler](./agents.md#section-assembler-and-genmd).

### `STRICT`

SQLite per-table option enforcing column types at insert time. Every Codemap table uses `STRICT`.

### `symbols` (table)

Functions / consts / classes / interfaces / types / enums, plus class members (`method`, `property`, `getter`, `setter`) and functions that an object or an assignment stores under a fixed name (`method`, `getter`, `setter`). A class field that holds a function is a `method`, with the columns of a method; other fields are `property`. The methods of a class expression have rows too, with the variable or field that holds the class as `parent_name` (else the class's own name, else the function around it); the class itself has none. A variable that holds a function in a wrapper call such as `memo(…)` is a `function` (see [`calls`](#calls-table)). TypeScript `namespace` and `module` declarations use kind `namespace`; a namespace inside `declare global` carries a `global namespace X` signature because that body is a separate declaration space from a file-local `namespace X` of the same name, and a function there carries `global f(): void`. Each segment of a dotted namespace owns its own lexical scope. For namespace members, `is_exported` tracks explicit exports from the enclosing namespace and implicit exports of dotted segments, and every member of an ambient namespace/module body (`declare namespace`, a `declare module "x"` body, any `.d.ts`) is exported: ambient bodies export everything unless a standalone export list or `export =` opts out, while a `declare global` body exports nothing to the file. A module-level `declare function` has a `function` row with `body_line_count` NULL; its overloads share one row, at the first signature. Class and namespace members carry the nearest named owner in `parent_name`; methods of an object carry the function around the object, NULL at module scope. Function-shaped rows may carry `return_type`, `is_async`, and `is_generator`. JSDoc tags in `doc_comment` power the `deprecated-symbols` and `visibility-tags` recipes; structured tags also land in `jsdoc_tags`. `members` is JSON for enums. See `SymbolRow`.

### `SymbolRow`

TS shape for one row of the `symbols` table.

---

## T

### `try_catch` (table)

One row per `TryStatement`. Flags include `catch_is_empty` (no statement in the catch body), `catch_logs_only` (catch body only calls `console.*`) and `catch_rethrows`. Powers `find-swallowed-errors`.

### `test_suites` (table)

Test metadata — describe / it / test / suite / context blocks with skip/only/todo/conditional flags and detected `framework` in `{vitest, jest, bun-test, node-test, mocha, unknown}`. Framework detection is per-file from imports (mixed-framework codebases handled automatically). `parent_suite_id` resolves nested describes. Powers `find-skipped-tests` + `tests-by-file` recipes.

### targeted reindex

Index mode that re-parses only the explicit file paths passed to `--files`. Skips git diff and the full glob. See `targetedReindex` in `src/application/index-engine.ts`.

### `templates/agents`

The `templates/agents/` directory shipped with the npm package. Source for `codemap agents init`, which copies (or symlinks, in interactive mode) the bundled rules and skills into the consumer's `.agents/`.

### tinyglobby

The glob implementation used on both Bun and Node (since the `collectFiles` refactor in PR #96 — `Bun.Glob` has no `ignore` option so the post-filter walked `node_modules` etc.; tinyglobby with `ignore` is ~12× faster). Returns POSIX-separated paths regardless of OS — why `cmd-validate.ts` normalises its inputs to POSIX.

### tracer bullet

A small end-to-end vertical slice (see [`.cursor/rules/tracer-bullets.mdc`](../.cursor/rules/tracer-bullets.mdc)). Used in PRs to validate the critical path before expanding.

### `type_heritage` (table)

One row per `extends` / `implements` edge on a class or interface. Populated at parse from oxc AST; `heritage-resolver` (pass 2, after bindings) fills `base_file_path` / `base_symbol_id` and sets `resolution_kind` (`same-file`, `imported`, `qualified-unresolved`, `unresolved`). Non-simple expression bases use `base_qualified_name = '(expression)'` and stay out of recipe walks. Incremental runs re-resolve the rows of changed files and of files that import a changed name (directly or through named and `export *` barrels). Powers `type-ancestors` and `type-descendants` recipes. **`file_path` param:** on `type-ancestors` it disambiguates the start symbol only; on `type-descendants` it also filters output to descendants in that file.

### `type_members` (table)

Properties and method signatures on interfaces and object-literal types, intersections included, with `doc_comment` and `line_start`. `symbol_name` references the parent `symbols.name`. `type` is null when the parser can't reconstruct the annotation. See `TypeMemberRow`.

### `TypeMemberRow`

TS shape for one row of the `type_members` table.

---

## U

### `unresolved_calls` (table)

Staging queue for call sites that **`resolveCalls`** could not bind after the bindings pass. Rows carry `file_path`, `caller_scope`, `callee_name`, and call-site position; deleted when resolved or when the call row is removed. Bundled recipe: `index-summary` (`calls_unresolved`). See [architecture § `calls` / `unresolved_calls`](./architecture.md#calls--function-scoped-call-edges-one-row-per-call-strict).

### `unresolved_calls_residual`

`meta` key (`meta.unresolved_calls_residual`) — global `COUNT(*)` on `unresolved_calls` after each resolve pass; surfaced by the `index-summary` recipe.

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
