---
alwaysApply: true
---

# Codemap

> For a **structural** question about **this project**, such as who calls or imports something, you can ask the Codemap index. Your own search and reading the files work too.

This project is indexed by **Codemap** — a local SQLite database (default **`.codemap/index.db`**) of structure: `files`, `symbols`, `imports`, `exports`, `dependencies`, `calls`, `components`, `markers`, `type_members`, `type_heritage`, `import_specifiers`, `scopes`, `references`, `bindings`, `function_params`, `dynamic_imports`, `jsx_elements`, `jsx_attributes`, `async_calls`, `try_catch`, `decorators`, `runtime_markers`, `test_suites`, `re_export_chains`, `module_cycles`, `file_metrics`, `file_churn` (every index pass), `css_variables`, `css_classes`, `css_keyframes`, `suppressions`, `boundary_rules`, and (after `codemap ingest-coverage <path>`) `coverage`. Full DDL: `codemap query --json "SELECT sql FROM sqlite_schema WHERE type='table'"` or MCP resource `codemap://schema`.

## How to query

```bash
codemap query --json "<SQL>"               # ad-hoc SQL (JSON output)
codemap query --json --recipe <id>         # recipe SQL (bundled or project-local; stable ordering; `actions` for the rows: once, on stderr)
codemap recipes --json               # canonical list of every bundled + project-local recipe id
```

**Use `DISTINCT`** on dependency / import queries — a file importing multiple specifiers from the same module produces duplicate rows.

**Row count:** no cap; add `LIMIT` and `ORDER BY` when you need bounded output. On failure, stdout is `{"error": "..."}` and the process exits 1.

**Evidence columns:** `rule-violations` adds **`reason`** and **`evidence_json`**, the rule that matched. The lists of unused code (`unimported-exports`, `exported-functions-without-callers`, `unreached-files`) add **`used`**, **`why`** and **`seen_at`** (`file:line`). They only have rows with `used` = `no`, and in `unimported-exports` also `in_own_file` (its own file uses it, so only `export` can go); `include_uncertain=1` adds `possibly` and `unknown`.

**Coverage columns:** `coverage_pct` is measured coverage from `ingest-coverage`; `null` means not measured, never 0%. `symbols-by-crap-score` rows add **`crap_score`** and leave out functions without measured coverage.

**Churn columns:** `churn-complexity` rows add **`churn_complexity_score`** (`weighted_commits × complexity`), **`churn_complexity_score_normalized`**, **`churn_trend`** — distinct from outcome alias **`most-imported`** → `fan-in`. Without Git: `churn.file` in the config.

**Dead-code evidence:** `unimported-exports`, `exported-functions-without-callers` and `unreached-files` list only what nothing uses (`used` = `no`); `unimported-exports` also lists what only its own file uses (`in_own_file`): never delete that code, only its `export` (`codemap apply remove-export-keyword`). What something may use is left out, and the answer says how many and why (`@codemap/left-out`); `include_uncertain=1` lists it with **`why`** and **`seen_at`**. **`coverage_pct`** 0 = the measured tests never ran the function, null = not measured. `unreached-files` lists a script started by hand too, so ask before deleting. These recipes add a message when the list is cut, or unsafe because it can name code that is in use (stderr, MCP `@codemap/warning`, HTTP `X-Codemap-Warning`).

**Limits for a pull request:** `codemap gate --base <ref> --json` lists the rows of a gate with `"scope": "introduced"` that weren't there at the merge base.

## Trigger patterns

The index has an answer for these questions:

| Question shape                                               | Table(s) / Recipe                                                                                                                                                      |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "What/which files import X?"                                 | `imports` (by `source`) or `dependencies` (by `to_path`)                                                                                                               |
| "Where is X defined?"                                        | `symbols`                                                                                                                                                              |
| "What does file X export?"                                   | `exports`                                                                                                                                                              |
| "Who depends on file X?" / "What does file X depend on?"     | `dependencies`                                                                                                                                                         |
| "Who calls X?" / "What does X call?"                         | `calls`                                                                                                                                                                |
| "Where is X used?" / "Every reference to X"                  | `--recipe find-references` (name-keyed)                                                                                                                                |
| "Every reference to X defined in file Y" (precise rename)    | `--recipe find-symbol-references` (bindings-precise)                                                                                                                   |
| Homonym-safe rename (scoped definition anchor)               | `--recipe rename-preview` with `define_in=<file_path>`; CLI `codemap rename <old> <new> [--define-in <file_path> [--define-line <n>]] [--in-file <path>] [--kind <k>]` |
| "Move this file or folder" (corrects all imports)            | CLI `codemap move <path> <new path> [--dry-run]`; tool `move`. Read `left_alone` and change those places by hand                                                       |
| "Move this function (class, type) to another file"           | CLI `codemap move <file>#<name> <other file> [--dry-run]`; tool `move`. Its imports come along, all importers follow                                                   |
| "Every write to X"                                           | `--recipe find-references --params name=X,writes_only=true`                                                                                                            |
| "Every fn taking a `User` param"                             | `--recipe find-by-param-type` (params `type_text=...`)                                                                                                                 |
| "What hooks does component X use?" / "List React components" | `components`                                                                                                                                                           |
| "What are the CSS variables/tokens for X?"                   | `css_variables`                                                                                                                                                        |
| "What CSS classes / keyframes are in X?"                     | `css_classes` / `css_keyframes`                                                                                                                                        |
| "Find all TODOs / FIXMEs / HACKs / NOTEs"                    | `markers`                                                                                                                                                              |
| "What fields does interface/type X have?"                    | `type_members`                                                                                                                                                         |
| "What does X extend / implement?" / type hierarchy           | `type_heritage` / `--recipe type-ancestors` / `--recipe type-descendants`                                                                                              |
| "Is X deprecated?" / "What's `@beta` / `@internal`?"         | `symbols.doc_comment` / `symbols.visibility`                                                                                                                           |
| "Where is `console.log` called?"                             | `--recipe find-console-calls` (or `runtime_markers`)                                                                                                                   |
| "What `process.env.X` vars does this app read?"              | `--recipe env-var-audit`                                                                                                                                               |
| "Find `.skip` / `.only` / `.todo` tests"                     | `--recipe find-skipped-tests`                                                                                                                                          |
| "Tests per file (counts + framework)"                        | `--recipe tests-by-file`                                                                                                                                               |
| "Are there import cycles?" / "Files in cycles"               | `--recipe circular-imports` / `module_cycles`                                                                                                                          |
| "Where is X really defined behind the barrel files?"         | `--recipe find-export-sites` (`to_file` / `to_name`) / `re_export_chains`                                                                                              |
| "Functions over 50 lines / deeply nested"                    | `--recipe large-functions` / `functions-by-cognitive-complexity --params min_score=0,min_nesting=4`                                                                    |
| "What's the cyclomatic / cognitive complexity of X?"         | `symbols.complexity` / `symbols.cognitive_complexity` (per function; class methods included)                                                                           |
| "What's the nesting depth of X?"                             | `symbols.nesting_depth`                                                                                                                                                |
| "Is symbol X tested?" / "What's the coverage of file Y?"     | `coverage` (after `codemap ingest-coverage`)                                                                                                                           |
| "Is there dead code?" / "Which exports does nobody call?"    | `--recipe exported-functions-without-callers` (`coverage_pct` null = not measured)                                                                                     |
| "Which exported functions are tested least?"                 | `--recipe exports-by-coverage` (needs `ingest-coverage`)                                                                                                               |
| "What does this package or file export?"                     | `--recipe public-api --params entry=<file or package>`                                                                                                                 |
| "Which libraries are used, and which names of one?"          | `--recipe package-usage` (`--params package=zod`)                                                                                                                      |
| "Which packages are declared, but not imported?"             | `--recipe package-mismatches` (also imported, but not declared; `evidence` says what was found)                                                                        |
| "Who imports this file, and which names?"                    | `--recipe importers-of-file --params target=<file>`                                                                                                                    |
| "Where else is the code of this file?"                       | `--recipe copies-of-file --params target=<file>` (needs `codemap --with-clones` once)                                                                                  |
| "Which files are unused?"                                    | `--recipe unreached-files` (code files that no entry file, test or package leads to; `named_in` = who still names it)                                                  |
| "Which enum members does nothing read?"                      | `--recipe unread-enum-members` (`impact State.Open` says where one is read)                                                                                            |
| "Which exports has nobody imported?"                         | `--recipe unimported-exports`                                                                                                                                          |
| "Which deprecated things are still used, and where?"         | `--recipe deprecated-symbols` (`--params places=true` for every use)                                                                                                   |
| "Which files does a change reach most from?"                 | `--recipe fan-in --params without_barrels=true` (importers per file, with measured `coverage_pct`)                                                                     |
| "What's complex and barely tested?"                          | `--recipe symbols-by-crap-score --params min_crap=0,min_complexity=10,max_coverage=50` (needs `ingest-coverage`)                                                       |
| "What's cognitively complex (nesting-heavy)?"                | `--recipe functions-by-cognitive-complexity` (default `min_score=15`; `--params min_score=20` to tighten)                                                              |
| "Structurally duplicate function bodies?"                    | `--recipe duplicates` (rename-insensitive `body_hash`; read a body with `codemap show <name> --source`)                                                                |
| "What files churn often AND are complex?"                    | `--recipe churn-complexity` (or `--params by_symbol=true`; without Git: `churn.file` in the config; alias `most-imported` → `fan-in`)                                  |
| "Which files change often and are badly tested?"             | `--recipe files-by-untested-churn` (needs `ingest-coverage`)                                                                                                           |

## Quick reference queries

| I need to...                       | Query                                                                                                                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find a symbol (fast tier)          | `codemap show <name>` or lone `codemap show --query 'name:Token'` (no `%` wildcard; optional `--kind` / `--in` stay fast); MCP: `show` (`name`, optional `kind`, `in`). `--source` / `source: true` adds the code |
| Field-qualified search (slow tier) | `codemap show --query 'kind:function name:Auth path:src/'` or `name:` with `%` as wildcard; MCP: `show` with `query` (names only)                                                                                 |
| Call path / neighborhood           | `codemap trace` / `explore` (or MCP twins; recipe: `call-path`)                                                                                                                                                   |
| Affected tests                     | `codemap affected --json` or MCP `affected`                                                                                                                                                                       |
| Find a symbol (fuzzy)              | `SELECT name, kind, file_path, line_start FROM symbols WHERE name LIKE '%...%'`                                                                                                                                   |
| Symbol docs                        | `SELECT name, signature, doc_comment FROM symbols WHERE name = '...'`                                                                                                                                             |
| Who imports this file?             | `SELECT DISTINCT from_path FROM dependencies WHERE to_path LIKE '%...'`                                                                                                                                           |
| What does this depend on?          | `SELECT DISTINCT to_path FROM dependencies WHERE from_path LIKE '%...'`                                                                                                                                           |
| Who calls X?                       | `SELECT DISTINCT caller_name, file_path FROM calls WHERE callee_name = '...' AND (provenance IS NULL OR provenance = 'ast') AND callee_resolution_kind IS NOT 'library'`                                          |
| Component info                     | `SELECT name, props_type, hooks_used FROM components WHERE name = '...'`                                                                                                                                          |
| TODOs in a file                    | `SELECT line_number, content FROM markers WHERE file_path LIKE '%...' AND kind = 'TODO'`                                                                                                                          |
| Deprecated symbols                 | `SELECT name, kind, file_path FROM symbols WHERE doc_comment LIKE '%@deprecated%'`                                                                                                                                |
| Symbol coverage                    | `SELECT name, hit_statements, total_statements, coverage_pct FROM coverage WHERE file_path = '...'`                                                                                                               |
| Exports nobody calls               | `codemap query --json --recipe exported-functions-without-callers`                                                                                                                                                |

## When Grep / Read IS appropriate

- Reading implementation details you need to edit.
- Reviewing logic, control flow, or business rules.
- Finding the lines that contain a text, such as a string, a comment or a condition. Use `codemap search '<text>'` when you need the function around the hit next, for example for `codemap impact`.

## Keeping the index fresh

After editing source files in this conversation, re-index before the next query:

```bash
codemap --files path/to/file1.tsx path/to/file2.ts   # targeted (fastest)
codemap                                              # incremental (auto-detects via git)
codemap --full                                       # after rebase, branch switch, or stale index
```

## Full reference

This rule covers priming. For the full CLI / recipes / schema DDL / MCP + HTTP / gates / apply / baseline reference, fetch the skill:

- **CLI:** `codemap skill` → topic index; `codemap skill <topic>` → one topic; `codemap skill --full` → full markdown
- **MCP:** read resource `codemap://skill` → topic index (`codemap://skill/<topic>` per topic, `codemap://skill/full` for the full skill)
- **HTTP:** `GET /resources/{encoded-uri}` against `codemap serve`

This rule itself is also served live: **`codemap rule`** / **`codemap://rule`** / the HTTP equivalent. The skill file that `codemap agents install` writes only points here, so `bun update @stainless-code/codemap` refreshes the served content without running it again.
