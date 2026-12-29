# Why Codemap

**Index:** [README.md](./README.md) · **Design:** [architecture.md](./architecture.md)

## The Problem

People and coding agents find their way in code by listing folders, searching for a text and reading files. A text search finds the word, also in comments and strings, and misses a use that goes through another name or a re-export. Who calls this function, what a change reaches and which test files import it are questions about the structure of the code.

## Position

**Codemap shows what a change touches, before and after you make it, in any codebase.** The [roadmap](./roadmap.md#strategy) says what that means for the product. "Any codebase" is where it goes. Today Codemap reads TypeScript, JavaScript and CSS, and the imports of Vue, Svelte, Astro and MDX files.

## When to reach for something else

Codemap is intentionally narrow. Pick the right tool for each question:

- **Text over several lines, binary files, replacing text** — `ripgrep` or your IDE search. **Reach for codemap** when you want a text and the function around it — `codemap search`.
- **In-editor types / refactor / hover** — `tsserver` and the LSP your editor wires up. **Reach for codemap** for read-side blast-radius questions — `codemap show` / `impact` ship as CLI / MCP / HTTP verbs.
- **Verdict-shaped lints** (severity levels, suppression comments, autofix suggestions) — `knip` / `jscpd` / `eslint --fix`. **Reach for codemap** when you want predicate-as-API analysis you compose yourself — `query --recipe exported-functions-without-callers` / `exports-by-coverage` / `visibility-tags` / `find-barrel-files` / `deprecated-symbols`. SQL is the API; verdicts are an output mode of recipes (e.g. `--format sarif` / `annotations`), never a primitive. **`codemap apply`** executes explicit diff rows you provide — it does not invent fixes like ESLint autofix does.
- **Semantic / embedding search** — an embedding index (different product class). **Reach for codemap** for structural facts; we don't ship LLM-in-the-box.
- **Whole-file reading** — your editor / `Read` tool. Codemap returns paths, line ranges, signatures; the agent still reads the snippets it needs.
- **Agent / decision-maker** — your agent host (Cursor, Claude Code, Codex). Codemap doesn't reason or generate; it answers.

What Codemap **is**: a deterministic, AST-backed SQLite index of structural facts (symbols, imports, exports, components, calls, dependencies, CSS tokens, markers) that an agent can query with SQL or a recipe.

For the canonical v1 product-shape contract — moats and floors — see [`roadmap.md § Non-goals (v1)`](./roadmap.md#non-goals-v1).

## The Solution

A pre-built SQLite index (`.codemap/index.db`) that extracts and structures code metadata at index time. Commands, recipes and SQL read it. Timings and methodology: [benchmark.md](./benchmark.md).

## Bundled CLI recipes

**Shipped SQL** for fan-out, fan-in, index stats, markers, components, etc. — **`codemap query --recipe`**, **`--json`**, **`codemap recipes --json`**, **`--print-sql`**, and examples: [Commands and options](../apps/docs/content/reference/cli.mdx) (canonical). The examples for agents default to **`codemap query --json`**. Agent-oriented SQL and schema: **`codemap skill`**, which the skill of **`codemap agents install`** points to.

## What we may say

These hold, and a test or a measurement backs each of them. For the sentences in our texts, [claims.md](./claims.md) names it:

- The answers come from the structure of the code.
- Codemap says when it knows that a caller may be missing.
- No code leaves the machine.
- Times of whole commands, from [benchmark.md § Numbers on the website](./benchmark.md#numbers-on-the-website).

Codemap makes no claim that agents answer better, faster or cheaper with it, and none about saved tokens or fewer tool calls. Our own trials with agents didn't show it.

## What parsing adds to a text search

The index holds parsed rows. A pattern over the text finds lines:

| Scenario     | Index                          | Traditional (naive regex)      |
| ------------ | ------------------------------ | ------------------------------ |
| CSS tokens   | Structured rows                | Raw `--var` matches (noise)    |
| TODO markers | All configured extensions      | Depends on glob scope          |
| Dependencies | Resolved edges (with tsconfig) | Import text without resolution |
| Components   | JSX/TSX heuristic + hooks      | Export-line regex (imprecise)  |

The index uses **AST-level parsing** where applicable — see [architecture.md § Parsers](./architecture.md#parsers) for how each file type is parsed.

## Questions that take one query

The same questions with the index, and with a text search:

| Query                                | Index (1 SQL)                                                                          | Traditional                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| "What depends on `utils/date.ts`?"   | `SELECT from_path FROM dependencies WHERE to_path LIKE '%utils/date%'`                 | Grep for import paths → resolve aliases manually → read tsconfig → follow re-exports |
| "Components using `useQuery` hook"   | `SELECT name, file_path FROM components WHERE hooks_used LIKE '%useQuery%'`            | Grep `useQuery` → filter to component files → disambiguate                           |
| "Heaviest files by dependency count" | `SELECT from_path, COUNT(*) AS n FROM dependencies GROUP BY from_path ORDER BY n DESC` | Scan every file for imports → approximate without resolver                           |
| "Exports from a specific module"     | `SELECT name, kind FROM exports WHERE file_path = '...'`                               | Read the file → parse mentally → identify exports vs internal                        |
| "All CSS animations in the project"  | `SELECT name, file_path FROM css_keyframes`                                            | Grep `@keyframes` across CSS files → parse names                                     |

## Codemap vs alternatives

Other "AI-friendly code intelligence" tools occupy different points in the design space. Each one is solving a different problem:

| Axis              | **Codemap**                                          | Linters (ESLint / oxlint / Biome)                              | Dead-code and copy finders (knip / jscpd)     | [Aider RepoMap](https://aider.chat) | LSP servers                 |
| ----------------- | ---------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------- | ----------------------------------- | --------------------------- |
| Primary thesis    | Query structure with **SQL**                         | Find bugs and enforce rules                                    | Find unused code / copied code                | Summarize repo into a context blob  | Per-edit semantic helpers   |
| Output shape      | Result rows from a SQL query                         | Findings with severity, many with a fix                        | Findings                                      | Markdown / token-budgeted text      | LSP messages over stdio     |
| Decides relevance | The agent (via SQL)                                  | The rules you turn on                                          | The tool (via static rules)                   | The tool (PageRank-style)           | The editor                  |
| Scope             | Structural facts (definitions, edges)                | Mostly one file; some rules use types or the import graph      | Whole project                                 | Whole-repo summary                  | One file at a time          |
| Storage           | Local SQLite (`.codemap/index.db`)                   | In-process; emits findings                                     | In-process; emits findings                    | In-prompt context                   | In-process index            |
| Best for          | "Who calls this / what breaks / which tests" lookups | "Is this line a mistake?" while you type and in CI             | "What can I delete or merge?"                 | First-touch context priming         | Editor-time refactoring     |
| Worst for         | Whole-file semantic understanding                    | Questions that no rule asks, such as all callers of a function | Granular structural lookups (different shape) | Targeted line-range reads           | Cross-cutting graph queries |

**Why this matters:** Codemap doesn't guess. Its answers come from fixed rules that you can read, and they say what is unknown. What to do with them is up to the agent. The same agent can use Codemap **and** a verdict-shaped linter **and** an LSP — they don't compete for the same slot.

**Next to a linter:** a rule checks a line, Codemap answers a question. It names every caller it finds of a function and the callers behind them, the tests that import a file, what a branch changed, and complexity next to coverage and Git churn. A few recipes find what a lint rule finds too, such as import cycles or `await` in a loop. If your linter already checks one of those, keep that check there.

### SQLite-backed code-index cohort

Several tools pre-index repos for AI agents (tree-sitter or AST parsers → SQLite or graph DB → MCP/CLI). The cohort includes srclight, ctxpp, KotaDB, codemogger, `@squirrelsoft/code-index`, QuickAST, and others. None share all three codemap axes at once:

| Axis             | Codemap                                                                                             | Typical cohort peer                             |
| ---------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Query API        | **SQL + recipes** (predicate-as-API)                                                                | Pre-baked MCP graph verbs or GraphRAG → Cypher  |
| Semantic layer   | **Pure structural** — no LLM in the box                                                             | Task-context bundling or NL Q&A over the index  |
| Extraction depth | Few languages, read in depth. More [with a stated level](./plans/rust-core.md#levels-of-a-language) | Many languages, often with less detail for each |
| CI substrate     | SARIF, gates, baselines, GitHub Action                                                              | Usually absent                                  |

| Scenario                                                                      | Reach for                                             |
| ----------------------------------------------------------------------------- | ----------------------------------------------------- |
| Compose a custom structural lint as SQL                                       | **Codemap**                                           |
| Fail a pull request only on the import boundaries it newly breaks, with SARIF | **Codemap**                                           |
| Coverage-aware export analysis                                                | **Codemap**                                           |
| Polyglot "who calls X" across many languages                                  | Multi-language index tools, until Codemap reads yours |
| Express/Next route inventory from framework plugins                           | Framework-aware index tools; codemap backlog          |
| Explore codebase in a 3D graph UI                                             | Graph visualization products (different lane)         |
| Ask NL questions over the whole repo                                          | Agent host + embeddings (not codemap)                 |

**Test-impact selection** ships via **`codemap affected`** and the MCP **`affected`** tool (dep-graph walk → test paths). **Framework route extraction** (Express / React Router / NestJS inventory) remains trigger-gated in [roadmap § Backlog](./roadmap.md#backlog).

For more on what Codemap deliberately does **not** do, see [When to reach for something else](#when-to-reach-for-something-else) above and [docs/roadmap.md § Non-goals](./roadmap.md#non-goals-v1).
