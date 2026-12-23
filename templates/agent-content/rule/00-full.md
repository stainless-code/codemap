---
alwaysApply: true
---

# Codemap

> **STOP.** Before you call Grep, Glob, SemanticSearch, or Read to answer a **structural** question about **this project** — query the Codemap SQLite index first.

This project is indexed by **Codemap** — a local SQLite database (default **`.codemap/index.db`**) of structure: `files`, `symbols`, `imports`, `exports`, `dependencies`, `calls`, `components`, `markers`, `type_members`, `type_heritage`, `import_specifiers`, `scopes`, `references`, `bindings`, `function_params`, `dynamic_imports`, `jsx_elements`, `jsx_attributes`, `async_calls`, `try_catch`, `decorators`, `jsdoc_tags`, `runtime_markers`, `test_suites`, `re_export_chains`, `module_cycles`, `file_metrics`, `file_churn` (every index pass or `codemap ingest-churn`), `css_variables`, `css_classes`, `css_keyframes`, `suppressions`, `boundary_rules`, and (after `codemap ingest-coverage <path>`) `coverage`. Full DDL: `codemap query --json "SELECT sql FROM sqlite_schema WHERE type='table'"` or MCP resource `codemap://schema`.

## How to query

```bash
codemap query --json "<SQL>"               # ad-hoc SQL (JSON output)
codemap query --json --recipe <id>         # recipe SQL (bundled or project-local; stable ordering; `actions` for the rows: once, on stderr)
codemap recipes --json               # canonical list of every bundled + project-local recipe id
```

**Use `DISTINCT`** on dependency / import queries — a file importing multiple specifiers from the same module produces duplicate rows.

**Row count:** no cap; add `LIMIT` and `ORDER BY` when you need bounded output. On failure, stdout is `{"error": "..."}` and the process exits 1.

**Evidence columns:** Some recipe rows (e.g. `rule-violations`, `unimported-exports`) add **`reason`** and **`evidence_json`** — factual detection path for agents, not pass/fail verdicts (`unimported-exports` includes `unresolved_import_blind_spot` when unresolved imports name the export).

**Coverage columns:** `high-crap-score` rows add **`coverage_source`** (`measured` \| `estimated`) and **`effective_coverage_pct`** — measured when `ingest-coverage` has a symbol row; else graph tiers 85/40/0% from test reachability (heuristic, not execution).

**Churn / hotspot columns:** `churn-complexity-hotspots` rows add **`hotspot_score`**, **`hotspot_score_normalized`**, **`churn_trend`** — distinct from outcome alias **`hotspots`** → `fan-in`. Non-git: `ingest_churn` / `ingest-churn` / `churn.file`.

**Confidence columns:** `untested-and-dead` rows add **`confidence`** — `high` = ingested coverage says 0%, `medium` = no coverage data, `low` = entry file of a framework. Both dead-code recipes add a message when the list is cut or unsafe (stderr, MCP `@codemap/warning`, HTTP `X-Codemap-Warning`). Read both before deletion.

**Audit attribution:** `codemap audit --base <ref>` (and MCP/HTTP `audit` with `base`) tags each `added` row with **`attribution: introduced | inherited`** — branch-new vs pre-existing at merge base. Filter actionable PR deltas with `jq '.deltas.deprecated.added[] | select(.attribution == "introduced")'`.

## Trigger patterns

If the question matches any of these, use the index instead of grepping:

| Question shape                                               | Table(s) / Recipe                                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "What/which files import X?"                                 | `imports` (by `source`) or `dependencies` (by `to_path`)                                                                                                                 |
| "Where is X defined?"                                        | `symbols`                                                                                                                                                                |
| "What does file X export?"                                   | `exports`                                                                                                                                                                |
| "Who depends on file X?" / "What does file X depend on?"     | `dependencies`                                                                                                                                                           |
| "Who calls X?" / "What does X call?"                         | `calls`                                                                                                                                                                  |
| "Where is X used?" / "Every reference to X"                  | `--recipe find-references` (name-keyed)                                                                                                                                  |
| "Every reference to X defined in file Y" (precise rename)    | `--recipe find-symbol-references` (bindings-precise)                                                                                                                     |
| Homonym-safe rename (scoped definition anchor)               | `--recipe rename-preview` with `define_in=<file_path>`; CLI `codemap rename <old> <new> [--define-in <file_path> [--define-line <n>]] [--in-file <prefix>] [--kind <k>]` |
| "Every write to X"                                           | `--recipe find-references --params name=X,writes_only=true`                                                                                                              |
| "Every fn taking a `User` param"                             | `--recipe find-by-param-type` (params `type_text=...`)                                                                                                                   |
| "What hooks does component X use?" / "List React components" | `components`                                                                                                                                                             |
| "What are the CSS variables/tokens for X?"                   | `css_variables`                                                                                                                                                          |
| "What CSS classes / keyframes are in X?"                     | `css_classes` / `css_keyframes`                                                                                                                                          |
| "Find all TODOs / FIXMEs / HACKs / NOTEs"                    | `markers`                                                                                                                                                                |
| "What fields does interface/type X have?"                    | `type_members`                                                                                                                                                           |
| "What does X extend / implement?" / type hierarchy           | `type_heritage` / `--recipe type-ancestors` / `--recipe type-descendants`                                                                                                |
| "Is X deprecated?" / "What's `@beta` / `@internal`?"         | `symbols.doc_comment` / `symbols.visibility`                                                                                                                             |
| "Leftover `console.log` calls"                               | `--recipe find-leftover-console` (or `runtime_markers`)                                                                                                                  |
| "What `process.env.X` vars does this app read?"              | `--recipe env-var-audit`                                                                                                                                                 |
| "Find `.skip` / `.only` / `.todo` tests"                     | `--recipe find-skipped-tests`                                                                                                                                            |
| "Tests per file (counts + framework)"                        | `--recipe tests-by-file`                                                                                                                                                 |
| "Are there import cycles?" / "Files in cycles"               | `--recipe circular-imports` / `module_cycles`                                                                                                                            |
| "Where is X really defined behind the barrel files?"         | `--recipe find-export-sites` (`to_file` / `to_name`) / `re_export_chains`                                                                                                |
| "Functions over 50 lines / deeply nested"                    | `--recipe large-functions` / `high-cognitive-complexity --params min_score=0,min_nesting=4`                                                                              |
| "What's the cyclomatic / cognitive complexity of X?"         | `symbols.complexity` / `symbols.cognitive_complexity` (per function; class methods included)                                                                             |
| "What's the nesting depth of X?"                             | `symbols.nesting_depth`                                                                                                                                                  |
| "Is symbol X tested?" / "What's the coverage of file Y?"     | `coverage` (after `codemap ingest-coverage`)                                                                                                                             |
| "What's structurally dead AND untested?"                     | `--recipe untested-and-dead`                                                                                                                                             |
| "Worst-covered exported functions"                           | `--recipe worst-covered-exports`                                                                                                                                         |
| "What does this package or file export?"                     | `--recipe public-api --params entry=<file or package>`                                                                                                                   |
| "Which libraries are used, and which names of one?"          | `--recipe package-usage` (`--params package=zod`)                                                                                                                        |
| "Who imports this file, and which names?"                    | `--recipe importers-of-file --params target=<file>`                                                                                                                      |
| "Where else is the code of this file?"                       | `--recipe copies-of-file --params target=<file>` (needs `--with-clones`)                                                                                                 |
| "Which exports has nobody imported?"                         | `--recipe unimported-exports`                                                                                                                                            |
| "Which deprecated things are still used, and where?"         | `--recipe deprecated-symbols` (`--params places=true` for every use)                                                                                                     |
| "What's risky to refactor right now?"                        | `--recipe refactor-risk-ranking`                                                                                                                                         |
| "What's high-complexity AND undertested?"                    | `--recipe high-crap-score --params min_crap=0,min_complexity=10,max_coverage=50` (estimated without `ingest-coverage`)                                                   |
| "Complex + undertested without coverage ingest?"             | `--recipe high-crap-score` (graph-estimated tiers; `coverage_source: estimated`; gives an order only)                                                                    |
| "What's cognitively complex (nesting-heavy)?"                | `--recipe high-cognitive-complexity` (default `min_score=15`; `--params min_score=20` to tighten)                                                                        |
| "Structurally duplicate function bodies?"                    | `--recipe duplicates` (rename-insensitive `body_hash`; triage with `snippet` before refactor)                                                                            |
| "What files churn often AND are complex?"                    | `--recipe churn-complexity-hotspots` (or `--params by_symbol=true`; non-git: `ingest_churn` / `ingest-churn` / `churn.file`; alias `hotspots` → `fan-in`)                |

## Quick reference queries

| I need to...                       | Query                                                                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find a symbol (fast tier)          | `codemap show <name>` or lone `codemap show --query 'name:Token'` (no `%` wildcard; optional `--kind` / `--in` stay fast); MCP: `show` / `snippet` (`name`, optional `kind`, `in`); recipe: `find-symbol-definitions` |
| Field-qualified search (slow tier) | `codemap show --query 'kind:function name:Auth path:src/'` or `name:` with `%` as wildcard; MCP: `show` / `snippet` with `query` (+ `with_fts` for free text)                                                         |
| Call path / neighborhood           | `codemap trace` / `explore` / `node` (or MCP twins; recipe: `call-path`)                                                                                                                                              |
| Affected tests                     | `codemap affected --json` or MCP `affected` (recipe: `affected-tests`)                                                                                                                                                |
| Find a symbol (fuzzy)              | `SELECT name, kind, file_path, line_start FROM symbols WHERE name LIKE '%...%'`                                                                                                                                       |
| Symbol docs                        | `SELECT name, signature, doc_comment FROM symbols WHERE name = '...'`                                                                                                                                                 |
| Who imports this file?             | `SELECT DISTINCT from_path FROM dependencies WHERE to_path LIKE '%...'`                                                                                                                                               |
| What does this depend on?          | `SELECT DISTINCT to_path FROM dependencies WHERE from_path LIKE '%...'`                                                                                                                                               |
| Who calls X?                       | `SELECT DISTINCT caller_name, file_path FROM calls WHERE callee_name = '...' AND (provenance IS NULL OR provenance = 'ast')`                                                                                          |
| Component info                     | `SELECT name, props_type, hooks_used FROM components WHERE name = '...'`                                                                                                                                              |
| TODOs in a file                    | `SELECT line_number, content FROM markers WHERE file_path LIKE '%...' AND kind = 'TODO'`                                                                                                                              |
| Deprecated symbols                 | `SELECT name, kind, file_path FROM symbols WHERE doc_comment LIKE '%@deprecated%'`                                                                                                                                    |
| Symbol coverage                    | `SELECT name, hit_statements, total_statements, coverage_pct FROM coverage WHERE file_path = '...'`                                                                                                                   |
| Untested + dead exports            | `codemap query --json --recipe untested-and-dead`                                                                                                                                                                     |

## When Grep / Read IS appropriate

- Reading implementation details you need to edit.
- Reviewing logic, control flow, or business rules.
- Searching for patterns the index doesn't capture (string literals inside function bodies, inline conditions, etc.).

## Keeping the index fresh

After editing source files in this conversation, re-index before the next query:

```bash
codemap --files path/to/file1.tsx path/to/file2.ts   # targeted (fastest)
codemap                                              # incremental (auto-detects via git)
codemap --full                                       # after rebase, branch switch, or stale index
```

## Full reference

This rule covers priming. For the full CLI / recipes / schema DDL / MCP + HTTP / audit / apply / baseline reference, fetch the skill:

- **CLI:** `codemap skill` → topic index; `codemap skill <topic>` → one topic; `codemap skill --full` → full markdown
- **MCP:** read resource `codemap://skill` → topic index (`codemap://skill/<topic>` per topic, `codemap://skill/full` for the full skill)
- **HTTP:** `GET /resources/{encoded-uri}` against `codemap serve`

This rule itself is also served live: **`codemap rule`** / **`codemap://rule`** / the HTTP equivalent. The on-disk `.agents/rules/codemap.md` and `.agents/skills/codemap/SKILL.md` are thin pointers — `bun update @stainless-code/codemap` auto-refreshes the served content without re-running `agents init`.

<!-- codemap-pointer-version: 2 -->
