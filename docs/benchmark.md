# Benchmarking & external project roots

**Index:** [README.md](./README.md) · **Why an index:** [why-codemap.md](./why-codemap.md)

**Two topics — pick the row that matches what you need:**

| You want to…                                                                                                                                             | Read                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Point Codemap at another directory** (large app clone, QA target) while hacking in **this** repo — `CODEMAP_*`, `.env`, where `.codemap/index.db` goes | [§ Indexing another project](#indexing-another-project)                           |
| **Measure SQL vs glob+read+regex** after an index exists — `src/benchmark.ts`, scenarios, fixtures                                                       | [§ The benchmark script](#the-benchmark-script)                                   |
| **Compare `codemap query` table vs `--json` stdout** (lines/bytes) on an existing index                                                                  | [§ Query stdout (`benchmark:query`)](#query-stdout-table-vs-json-benchmarkquery)  |
| **Guardrail full-rebuild per-phase walls against a base commit** (local + weekly scheduled)                                                              | [§ Perf baseline (regression guardrail)](#perf-baseline-regression-guardrail)     |
| **Measure time and peak memory of a full index** on six repositories, or compare two builds of codemap                                                   | [§ Full index of six repositories](#full-index-of-six-repositories)               |
| **Measure the everyday jobs** on the same repositories: lookups, updates, the MCP server                                                                 | [§ Everyday jobs on the six repositories](#everyday-jobs-on-the-six-repositories) |
| **A/B agent eval** — probe, live MCP, and log comparison on fixed probes                                                                                 | [§ Agent eval harness](#agent-eval-harness)                                       |

---

## Indexing another project

Develop Codemap in **this repository** but index a **different tree** (e.g. another clone). That project does **not** need Codemap as a dependency.

**Precedence:** `--root <path>` (CLI) → **`CODEMAP_ROOT`** → **`CODEMAP_TEST_BENCH`** → `process.cwd()`.

**Day-to-day (Cursor on this repo):**

1. Copy [`.env.example`](../.env.example) to **`.env`** here (gitignored).
2. Set **`CODEMAP_TEST_BENCH`** to the **absolute path** of the project to index.

[Bun](https://bun.sh) loads `.env` from the current working directory when you run `bun src/index.ts`, so the index targets that tree without passing `--root` each time.

**One-off:**

```bash
CODEMAP_TEST_BENCH=/absolute/path/to/your-app bun src/index.ts --full
```

Use **`CODEMAP_ROOT`** instead of **`CODEMAP_TEST_BENCH`** if you prefer; behavior is the same.

**Where `.codemap/index.db` lives:** defaults to **`<indexed-project-root>/.codemap/index.db`**, not inside the Codemap repo. The codemap-managed `<state-dir>/.gitignore` reconciler ignores it automatically on first boot; no manual `.gitignore` edits needed.

**Agents:** Work in the **stainless-code/codemap** window with [`.agents/rules/codemap.md`](../.agents/rules/codemap.md) and the [skill](../.agents/skills/codemap/SKILL.md). Queries resolve against whatever **`CODEMAP_*`** / **`--root`** selected.

---

## The benchmark script

`src/benchmark.ts` compares **indexed SQL** vs a **traditional** path (glob → read → regex). It does **not** configure which project is indexed — use [§ Indexing another project](#indexing-another-project) or `CODEMAP_ROOT=fixtures/minimal` first, then run the script.

### Overview

1. **Indexed** — single SQL query against `.codemap/index.db`
2. **Traditional** — glob (same implementation as the indexer — [packaging.md § Node vs Bun](./packaging.md#node-vs-bun)) → **`readFileSync`** → regex match (simulates what AI agent tools like Grep/Read/Glob do)

For **repeatable** numbers, use **`fixtures/minimal/`** ([Fixtures](#fixtures)) or index your own app with **`CODEMAP_ROOT`** before running the script.

### Prerequisites

The database must exist (otherwise the script errors on the warmup query). Build the index once:

```bash
bun src/index.ts
# or a clean slate:
bun src/index.ts --full
```

From an installed package, the same commands work as `codemap` / `codemap --full` (see [README.md](../README.md)).

### Running

```bash
# Summary table (includes reindex timing at the end)
bun src/benchmark.ts

# Verbose — shows per-scenario breakdown and result samples
bun src/benchmark.ts --verbose
```

### Query stdout: table vs JSON (`benchmark:query`)

After **`bun src/index.ts`** (or **`codemap`**) has created **`.codemap/index.db`** in the project you are measuring:

```bash
bun run benchmark:query
```

This runs **`scripts/benchmark-query-output.ts`**, which executes the same SQL with and without **`--json`** and prints line and byte counts. Default output uses **`console.table`**; **`--json`** emits a single JSON array — typically **smaller and easier for agents** to parse (see bundled **`templates/agents/`**). Requires a non-empty index at the repo root you run from.

### Custom scenarios (`CODEMAP_BENCHMARK_CONFIG`)

For a **specific** checkout (e.g. large app), you can replace or extend the eight built-in demo scenarios with JSON so the **Results** column lines up with **indexed SQL** vs **glob + regex** on the same corpus.

```bash
# Use a real checkout path — /path/to/repo in docs is a placeholder only.
# Resolve CODEMAP_BENCHMARK_CONFIG from the shell cwd (see below).
CODEMAP_ROOT=/absolute/path/to/your-app CODEMAP_BENCHMARK_CONFIG=fixtures/benchmark/my.local.json bun src/benchmark.ts
```

- **Tracked example:** [fixtures/benchmark/scenarios.example.json](../fixtures/benchmark/scenarios.example.json) — copy to `*.local.json` (see [.gitignore](../.gitignore); do not commit proprietary paths).
- **`CODEMAP_BENCHMARK_CONFIG`** is passed to **`path.resolve()`** from **`process.cwd()`** — use an absolute path or a path relative to where you run the command (not relative to **`src/`**).
- Each entry has **`name`**, **`indexedSql`**, and **`traditional`**: either **`{ "globs": [...], "regex": "...", "mode": "files" | "matches" }`** or **`{ "builtin": "fanoutImportLines" }`** (line-scan proxy paired with indexed **`--recipe fan-out`** SQL in default scenario 8 — not the same code path). **`indexedSql`** must be a **single** read-only **`SELECT`** (or **`WITH` … `SELECT`**) — mutating statements are **rejected** at load time.
- **`traditional.regex`:** treated as trusted input from your local JSON (benchmark tooling is developer-facing). **`mode": "files"`** reuses one **`RegExp`** per scenario for efficiency.
- **`replaceDefault`:** `true` (default) uses only this list; `false` **appends** these scenarios after the built-in eight.

### Methodology

Each scenario runs both approaches back-to-back on the same machine, same data. Measured:

| Metric     | What it captures                                                                             |
| ---------- | -------------------------------------------------------------------------------------------- |
| Index Time | Wall-clock time for the SQL query                                                            |
| Trad. Time | Wall-clock time for glob + read all matching files + regex search                            |
| Results    | Number of matches returned                                                                   |
| Files Read | How many **unique** files the traditional approach read (overlapping globs are deduplicated) |
| Bytes Read | Total source bytes loaded for those unique paths (each file counted once)                    |
| Speedup    | `traditionalMs / indexMs`                                                                    |

**Important**: the traditional approach simulates best-case AI tool behavior — it reads files in-process with Bun's fast I/O. Real AI agent tool calls add network round-trips, context window serialization, and multiple turn overhead that make the gap significantly larger.

### CLI and runtime startup

This document measures **indexed SQL vs traditional glob/read** on an existing database — **not** process startup time or **Node vs Bun** as runtimes.

- **Lazy CLI:** **`dist/index.mjs`** stays small; **`codemap --help`** / **`version`** load only bootstrap + the matching **dynamic import** chunk ([architecture.md § Layering](./architecture.md#layering)).
- **Node vs Bun:** **`console.table`** output can differ slightly; SQL semantics match ([packaging.md § Node vs Bun](./packaging.md#node-vs-bun)). This benchmark does not compare Node vs Bun startup or wall time.

**CI** runs **`node dist/index.mjs query "SELECT 1"`** after build to smoke-test the **Node + better-sqlite3** path ([`ci.yml`](../.github/workflows/ci.yml)).

### Scenarios

| #   | Scenario                                | What it tests                                                       |
| --- | --------------------------------------- | ------------------------------------------------------------------- |
| 1   | Find where `usePermissions` is defined  | Symbol lookup by name — needle in haystack                          |
| 2   | List React components (TSX/JSX)         | AST `components` table vs export-line regex                         |
| 3   | Files that import from `~/api/client`   | Large result set — LIKE scan vs grep                                |
| 4   | Find all TODO/FIXME markers             | Cross-file scan — all file types                                    |
| 5   | CSS design tokens (custom properties)   | Domain-specific extraction — structured vs raw regex                |
| 6   | Components in `shop/` subtree           | Scoped component discovery                                          |
| 7   | Reverse deps: who imports `utils/date`? | Dependency graph traversal                                          |
| 8   | Top 10 by dependency fan-out            | Same SQL as **`codemap query --recipe fan-out`** vs line-scan proxy |

### Recipes vs ad-hoc SQL

**`codemap query --recipe <id>`** expands to the same SQL as pasting that string after **`codemap query`** ([README § CLI](../README.md#cli) — **`--print-sql`**, **`--recipes-json`**). There is no extra query cost beyond parsing argv — **recipe vs hand-written SQL is not a separate benchmark**.

- **`fan-out-sample`** uses **`GROUP_CONCAT`** for sample targets (portable).
- **`fan-out-sample-json`** uses **`json_group_array`** in the same shape (requires SQLite JSON1). Prefer **`fan-out-sample`** when JSON1 is unavailable.

### Results

**Snapshot only — not CI-gated.** Regenerate with `bun run benchmark` or `bun src/benchmark.ts` after reindexing; numbers vary by machine, thermal state, and tree size.

Example snapshot from `bun src/benchmark.ts` immediately after `bun src/index.ts --full` on **this repository** (small tree; many scenario counts are zero). Numbers vary by machine and project. Schema, indexes, and content fingerprints: [architecture.md § Schema](./architecture.md#schema).

| Scenario                                | Index Time | Results | Trad. Time | Results | Files Read | Bytes Read | Speedup  |
| --------------------------------------- | ---------- | ------- | ---------- | ------- | ---------- | ---------- | -------- |
| Find where `usePermissions` is defined  | 55µs       | 0       | 5.65ms     | 0       | 13         | 76.3 KB    | **104×** |
| List React components (TSX/JSX)         | 85µs       | 0       | 3.54ms     | 0       | 0          | 0 B        | **42×**  |
| Files that import from `~/api/client`   | 69µs       | 0       | 4.32ms     | 0       | 13         | 76.3 KB    | **63×**  |
| Find all TODO/FIXME markers             | 75µs       | 10      | 4.23ms     | 9       | 26         | 164.2 KB   | **57×**  |
| CSS design tokens (custom properties)   | 47µs       | 0       | 2.78ms     | 0       | 0          | 0 B        | **59×**  |
| Components in `shop/` subtree           | 40µs       | 0       | 2.61ms     | 0       | 0          | 0 B        | **66×**  |
| Reverse deps: who imports `utils/date`? | 39µs       | 0       | 3.59ms     | 0       | 13         | 76.3 KB    | **93×**  |
| Top 10 by dependency fan-out            | 81µs       | 2       | 15.24ms    | 10      | 56         | 163.4 KB   | **188×** |

**Totals** (8 scenarios; sample run on this repo after adding scenario 8): Index ~1.1ms vs Traditional ~140ms (**~132× overall**). Traditional bytes read total ~940 KB on that run — your tree and hardware will differ. Older 7-scenario snapshots showed ~408µs / ~27ms / ~393 KB.

On a **large app** indexed via `--root`, the same queries typically return non-zero rows; the indexed side stays sub-millisecond while the traditional side reads megabytes for broad globs. Repeatable numbers: [Fixtures](#fixtures).

#### Run-to-run variance

On a small repo, totals move with noise and thermal variance. On a large indexed tree, **per-scenario** index times stay sub-millisecond while traditional times scale with files read. Re-run `bun src/benchmark.ts` after changing code or index target.

The script’s **reindex** section averages **3 internal runs** per mode; full-rebuild wall time varies with disk and CPU load.

The indexed CSS scenario uses `ORDER BY name LIMIT 50`. The **fan-out** row’s indexed path uses **`getQueryRecipeSql("fan-out")`** from **`src/application/query-recipes.ts`** (same text as **`codemap query --recipe fan-out`**). Other default scenarios’ SQL lives in **`src/benchmark-default-scenarios.ts`**; custom JSON is loaded in **`src/benchmark-config.ts`** (keep **`fixtures/benchmark/scenarios.example.json`** in sync when recipe SQL changes).

### Key takeaways

#### Speed

Indexed queries use **covering / partial indexes** on the SQLite side; the traditional path scales with **files read** and regex work. PRAGMAs and index design: [architecture.md § SQLite Performance Configuration](./architecture.md#sqlite-performance-configuration).

#### Accuracy

Structured parsing vs regex tradeoffs (components, CSS, markers, imports): [why-codemap.md § Accuracy Gains](./why-codemap.md#accuracy-gains).

#### Token impact (AI agents)

[why-codemap.md § Token Efficiency](./why-codemap.md#token-efficiency).

#### Reindex cost

The benchmark also measures the cost of keeping the index fresh (3 runs each, same session as the table above):

| Scenario                 | Avg   | Min   | Max   |
| ------------------------ | ----- | ----- | ----- |
| Targeted (3 files)       | ~38ms | ~37ms | ~39ms |
| Incremental (no changes) | ~59ms | ~57ms | ~62ms |
| Full rebuild             | ~87ms | ~85ms | ~89ms |

**Full rebuild** uses worker thread parallelism (N workers for file I/O + parsing), deferred index creation, generic `batchInsert` helper, and sorted inserts — see [architecture.md § Full Rebuild Optimizations](./architecture.md#full-rebuild-optimizations).

**Targeted reindex** (`--files`) is the fastest option when the AI knows which files it modified — it skips git diff and filesystem scanning entirely. Incremental uses DB-sourced `indexedPaths` instead of a full `collectFiles()` glob scan, and passes only changed files to the indexer. Both are fast enough to run after every editing step. Full rebuild is appropriate when switching branches or after a rebase.

## One-file incremental reindex

Run [`scripts/benchmark-incremental.ts`](../scripts/benchmark-incremental.ts) with two built CLI entry points:

```bash
bun scripts/benchmark-incremental.ts /path/to/before/dist/index.mjs dist/index.mjs
```

The script generates 2,000 TypeScript files in 500 independent chains. Each chain has a leaf, a named re-export, a star re-export, and a consumer call. Every sample starts with a fresh full index and then edits one leaf. The script checks that the incremental run indexed one file and that the existing consumer's binding points to the moved declaration. It alternates baseline and candidate for five samples each.

For #349, the baseline was `2a08323`, the parent of `8e23821` and a descendant of the #279 implementation. To reproduce phase timings on the baseline, add `performance: wantPerformance,` to the incremental `indexFiles` options next to `existingHashes: diff.existingHashes` in `src/application/run-index.ts` before building. This enables the existing timers. Build both revisions with `bun run build` and use the same Node version for both.

Measured on a 12-core Apple M2 Pro (arm64), macOS 15.8.1, with Node 24.22.3 for the CLI and Bun 1.4.5 for the driver. Values are medians and observed ranges in milliseconds.

| Metric          |        Before |         After |
| --------------- | ------------: | ------------: |
| Bindings phase  |       4 (4–4) |       1 (1–1) |
| Index run total |    32 (31–33) |    27 (26–28) |
| End-to-end CLI  | 223 (220–250) | 220 (214–243) |

The bindings phase fell by 3 ms and the index run total fell by 5 ms. The bindings timer starts after scope expansion, so the index total also captures the change in scope discovery. The end-to-end ranges overlap. That measurement includes process startup, change discovery, churn ingestion, and reporting.

## Full index of six repositories

[`scripts/measure-full-index.ts`](../scripts/measure-full-index.ts) makes full indexes of real repositories, from small to huge, and prints the time and peak memory of each phase, the total and the size of the index. It runs a built codemap with Node.

```bash
bun run build
bun run measure                          # all six, 3 runs each
bun run measure vscode --runs 5          # one of them
bun run measure ~/code/my-app            # any folder
bun run measure cal.com --build 0.12.0 --build dist/index.mjs   # compare two builds
```

- **Repositories:** codemap, typescript-eslint, cal.com, webpack, n8n and vscode, each pinned to a commit in [`fixtures/benchmark/repositories.json`](../fixtures/benchmark/repositories.json) and fetched on first use.
- **Builds:** a built `dist/index.mjs` or a version from npm. With two, the one that goes first alternates.
- **Output:** a Markdown table for each repository with the median, and the lowest and highest value in brackets. In a single run the phases add up to the total exactly; medians can differ a little. `--out <file>` chooses where the JSON with every run goes.
- **Total** is the time from the start of the process to its end. `other` is what no phase covers, for example the start of Node and closing the database.
- **Memory** is the resident memory of codemap and its child processes together, sampled every 100 ms. Worker threads are part of the main process. Child processes need a usable `ps`, as on macOS and most Linux systems. Without one (Windows, BusyBox) the phases count the main process only, and a build without a memory report shows `–`. Memory that two processes share is counted twice, and a peak shorter than 100 ms can be missed.
- **Older builds:** up to 0.12.0 the report has no memory and fewer phases. The peak of the whole run is still measured, from outside, and the missing phases are in `other`.
- **A run that fails** is listed with its reason and phase, for example `out of memory, phase: insert`, and the command ends with exit code 1. Builds up to 0.12.0 can't name the phase.
- **Shared machine:** `--max-load 10` waits before each run until the load average is below 10. The JSON has the load at the start of each run.
- **Disk:** clones and indexes need about 10 GB in `codemap-measure` in the temporary folder. The index is deleted after each run; delete the rest yourself. `--out` must be outside the measured folder, or the next run would index it.

**`churn` is not realistic here.** The clones have one commit, so Git reports every file as added once. In a clone with its full history this phase reads all commits and takes longer.

### Codemap 0.12.0

Version 0.12.0 from npm, measured on 2026-12-22 on an Apple M4 Max (16 cores, 64 GB), macOS 27.2.1, Node 24.22.3 with its default heap. Three runs, median (lowest–highest); 1 GB is 1024³ bytes. The machine was shared: the load average before each run was between 6 and 10, and codemap ran with `nice -n 15`. A quiet machine is faster.

| Repository        | Commit     |   Files |            Total time |         Peak memory | Index size |
| ----------------- | ---------- | ------: | --------------------: | ------------------: | ---------: |
| codemap           | `8f70d766` |     997 |       2.4 s (2.3–2.5) | 0.94 GB (0.94–0.96) |    0.09 GB |
| typescript-eslint | `6a7b0eaa` |   3,447 |       2.4 s (2.3–3.2) | 0.86 GB (0.86–0.91) |    0.09 GB |
| cal.com           | `ae027bb7` |   6,105 |    11.7 s (11.6–12.4) | 2.01 GB (2.00–2.05) |    0.46 GB |
| webpack           | `f3700496` | 110,479 |    33.1 s (32.1–34.9) | 2.30 GB (2.29–2.32) |    0.77 GB |
| n8n               | `0240373f` |  36,085 |   97.3 s (95.6–115.4) | 3.87 GB (3.85–3.87) |    4.98 GB |
| vscode            | `374cee6a` |  18,919 | 127.3 s (119.8–138.6) | 6.37 GB (6.23–6.39) |    6.33 GB |

Version 0.12.0 can't report the memory of a phase. The next table is from the first build that can, which indexes with the same code as 0.12.0, in runs that alternated with those above: median time / median peak memory.

| Phase              |        codemap | typescript-eslint |         cal.com |         webpack |             n8n |           vscode |
| ------------------ | -------------: | ----------------: | --------------: | --------------: | --------------: | ---------------: |
| `collect`          | 0.0 s / 0.1 GB |    0.1 s / 0.1 GB |  0.1 s / 0.1 GB |  2.7 s / 0.3 GB |  0.5 s / 0.1 GB |   0.3 s / 0.1 GB |
| `parse`            | 0.5 s / 0.8 GB |    0.3 s / 0.9 GB |  1.5 s / 2.1 GB |  6.9 s / 2.3 GB |  5.8 s / 3.9 GB |   7.8 s / 6.5 GB |
| `insert`           | 0.5 s / 1.0 GB |    0.6 s / 0.9 GB |  2.9 s / 2.1 GB |  9.9 s / 2.3 GB | 23.0 s / 3.9 GB |  25.7 s / 6.4 GB |
| `index_create`     | 0.4 s / 1.0 GB |    0.3 s / 0.9 GB |  2.1 s / 2.1 GB |  3.2 s / 1.6 GB | 26.7 s / 3.3 GB |  36.2 s / 5.8 GB |
| `bindings`         | 0.3 s / 0.9 GB |    0.2 s / 0.8 GB |  2.6 s / 1.8 GB |  2.2 s / 1.3 GB | 11.9 s / 3.4 GB |  16.7 s / 5.4 GB |
| `module_cycles`    | 0.0 s / 0.9 GB |    0.0 s / 0.8 GB |  0.0 s / 1.8 GB |  0.0 s / 1.3 GB |  0.1 s / 3.4 GB |   0.1 s / 5.4 GB |
| `re_export_chains` | 0.0 s / 0.9 GB |    0.0 s / 0.8 GB |  0.0 s / 1.8 GB |  0.0 s / 1.3 GB |  0.1 s / 3.4 GB |   0.0 s / 5.4 GB |
| `heritage`         | 0.0 s / 0.9 GB |    0.0 s / 0.8 GB |  0.2 s / 1.8 GB |  0.4 s / 1.3 GB |  4.4 s / 3.5 GB |   6.2 s / 5.4 GB |
| `calls`            | 0.2 s / 0.9 GB |    0.2 s / 0.8 GB |  1.0 s / 1.8 GB |  1.4 s / 1.4 GB | 11.8 s / 3.6 GB |  12.6 s / 5.4 GB |
| `churn`            | 0.1 s / 0.9 GB |    0.1 s / 0.8 GB |  0.3 s / 2.0 GB |  2.9 s / 1.6 GB |  1.1 s / 3.7 GB |   0.9 s / 5.5 GB |
| `stats`            | 0.0 s / 0.9 GB |    0.0 s / 0.8 GB |  0.1 s / 2.0 GB |  0.1 s / 1.4 GB |  1.4 s / 3.6 GB |   2.0 s / 5.3 GB |
| `commit`           | 0.1 s / 0.9 GB |    0.1 s / 0.8 GB |  0.6 s / 1.9 GB |  0.9 s / 1.4 GB |  7.6 s / 3.6 GB |   9.5 s / 5.3 GB |
| `other`            | 0.2 s / 1.0 GB |    0.3 s / 0.9 GB |  0.4 s / 2.1 GB |  1.8 s / 2.3 GB |  2.7 s / 3.9 GB |   2.9 s / 6.3 GB |
| **Total**          | 2.4 s / 1.0 GB |    2.4 s / 0.9 GB | 11.9 s / 2.1 GB | 32.5 s / 2.3 GB | 97.6 s / 3.9 GB | 121.0 s / 6.5 GB |

Run both again with `nice -n 15 bun run measure --max-load 10 --build 0.12.0 --build dist/index.mjs`.

## Everyday jobs on the six repositories

`bun run measure --everyday` measures what people and agents do all day, on the same repositories and with the same options as [a full index](#full-index-of-six-repositories): `--build`, `--runs`, `--max-load` and `--out`. The jobs use the real command line and a real MCP connection.

```bash
bun run measure --everyday                       # all six, 3 runs each
bun run measure n8n --everyday --build 0.12.0 --build dist/index.mjs   # compare two builds
```

One run does these jobs, in this order:

1. **First lookup without an index:** a function by its name, with the recipe `find-symbol-definitions` and then, again without an index, with `codemap show`.
2. **On the finished index:** `show`, `impact` (direct callers) and the recipe `fan-in`, which reads the whole repository. First from the command line, then from one running MCP server. The server's time to its first answer counts from the start of its process.
3. **Updates:** `codemap` after one edited file, a query after that edit was committed, and `codemap` after 200 more edited files.
4. **The MCP server without an index,** from its start to the first right answer.

- **Checking for changes:** `query` first looks for changed files, on the command line and in the server. `show` and `impact` answer from the finished index as it is, so their times contain no such check.
- **Edits** are the same in every run: a small function at the end of the same files. The clone is reset afterwards.
- **Answers are checked.** A wrong or empty one fails the run and names the job. The known answers are in [`fixtures/benchmark/repositories.json`](../fixtures/benchmark/repositories.json), for the pinned commits, and were not taken from codemap: the place of a definition was read in the source, and the importers of a file were counted from the import lines. For `impact`, `git grep` counts the calling files during the run. An update must list exactly the edited files.
- **Pick a new symbol with care** when a commit moves: only one definition, and callers that `git grep` finds in code files. `impact` lists callers by name, so callers with the same name, such as two test files that call at the top level, show up as one.
- **Git history:** the clone of n8n has its full history for these jobs (30,311 commits, a download of about 700 MB). The others have one commit, so their query after a commit reads almost no history.
- **Memory** of a command is the highest of the samples and what the system reports for its process. Between two questions to a running server it is the server's.

### Codemap 0.12.0, everyday jobs

Version 0.12.0 from npm, measured on 2026-12-23 on the same machine as [the full index](#codemap-0120): Apple M4 Max, Node 24.22.3. Five runs for the first four repositories, three for n8n and vscode; median (lowest–highest). The load average before each run was below 10, and codemap ran with `nice -n 15`.

| Job                                          |          codemap | typescript-eslint |          cal.com |         webpack |              n8n |           vscode |
| -------------------------------------------- | ---------------: | ----------------: | ---------------: | --------------: | ---------------: | ---------------: |
| First lookup without an index, recipe        | 377 ms (375–528) |  631 ms (629–745) |  0.7 s (0.7–1.2) |   12 s (6.2–12) |  2.0 s (1.9–3.3) |  2.8 s (2.7–3.3) |
| First lookup without an index, `show`        |  2.3 s (2.3–2.4) |   2.2 s (2.2–2.3) |     12 s (11–13) |    33 s (29–37) |  111 s (111–115) |  125 s (116–129) |
| CLI: symbol lookup                           |    87 ms (85–90) |     86 ms (86–87) |   86 ms (83–137) | 119 ms (83–121) |    87 ms (82–89) | 121 ms (119–124) |
| CLI: impact                                  |    88 ms (87–91) |     89 ms (87–92) |   92 ms (89–124) |   90 ms (87–92) |    85 ms (84–87) |   98 ms (92–119) |
| CLI: recipe over all files                   | 135 ms (134–137) |  264 ms (258–266) | 275 ms (270–297) | 2.7 s (2.3–3.1) | 663 ms (653–733) | 550 ms (526–586) |
| MCP: start to first answer, with an index    | 390 ms (381–428) |  631 ms (629–662) | 689 ms (643–704) | 5.2 s (4.5–6.0) |  1.3 s (1.3–1.4) |  1.0 s (1.0–1.2) |
| MCP: symbol lookup                           |     17 ms (9–22) |       9 ms (9–10) |     19 ms (9–20) |   13 ms (12–17) |    12 ms (11–18) |    17 ms (11–19) |
| MCP: impact                                  |     10 ms (9–18) |     10 ms (10–26) |    12 ms (10–18) |   14 ms (13–17) |    11 ms (11–12) |    11 ms (11–14) |
| MCP: recipe over all files                   |    43 ms (40–44) |  163 ms (156–171) | 173 ms (164–177) | 2.3 s (2.1–2.9) | 542 ms (538–572) | 347 ms (337–400) |
| Update after 1 edited file                   | 277 ms (267–282) |  344 ms (334–351) | 425 ms (422–436) | 2.7 s (2.5–3.1) |  1.8 s (1.8–2.3) |  2.7 s (2.6–3.0) |
| First query after a commit                   | 234 ms (234–235) |  490 ms (470–508) | 561 ms (556–630) | 5.2 s (4.6–5.6) |  2.0 s (2.0–2.1) |  1.4 s (1.3–1.5) |
| Update after 200 edited files                |  2.3 s (2.2–2.3) |   1.5 s (1.5–1.5) |  2.0 s (2.0–2.2) | 6.5 s (6.0–7.2) |     20 s (20–21) |     35 s (33–37) |
| MCP: start to first answer, without an index |  2.5 s (2.5–2.6) |   2.5 s (2.4–2.5) |     12 s (11–13) |    34 s (30–36) |  110 s (108–112) |  128 s (124–135) |

Median peak memory of the same runs; 1 GB is 1024³ bytes:

| Job                                          | codemap | typescript-eslint | cal.com | webpack |     n8n |  vscode |
| -------------------------------------------- | ------: | ----------------: | ------: | ------: | ------: | ------: |
| First lookup without an index, recipe        | 0.26 GB |           0.22 GB | 0.27 GB | 0.33 GB | 0.34 GB | 0.48 GB |
| First lookup without an index, `show`        | 0.95 GB |           0.87 GB | 2.00 GB | 2.29 GB | 4.76 GB | 6.29 GB |
| CLI: symbol lookup                           | 0.08 GB |           0.08 GB | 0.08 GB | 0.12 GB | 0.08 GB | 0.08 GB |
| CLI: impact                                  | 0.08 GB |           0.08 GB | 0.08 GB | 0.12 GB | 0.08 GB | 0.08 GB |
| CLI: recipe over all files                   | 0.09 GB |           0.11 GB | 0.12 GB | 0.41 GB | 0.20 GB | 0.15 GB |
| MCP: start to first answer, with an index    | 0.16 GB |           0.22 GB | 0.22 GB | 0.76 GB | 0.39 GB | 0.29 GB |
| MCP: symbol lookup                           | 0.10 GB |           0.12 GB | 0.12 GB | 0.37 GB | 0.20 GB | 0.16 GB |
| MCP: impact                                  | 0.10 GB |           0.12 GB | 0.12 GB | 0.37 GB | 0.20 GB | 0.15 GB |
| MCP: recipe over all files                   | 0.10 GB |           0.13 GB | 0.13 GB | 0.50 GB | 0.22 GB | 0.20 GB |
| Update after 1 edited file                   | 0.18 GB |           0.17 GB | 0.24 GB | 0.53 GB | 0.51 GB | 0.53 GB |
| First query after a commit                   | 0.11 GB |           0.15 GB | 0.20 GB | 0.55 GB | 0.39 GB | 0.31 GB |
| Update after 200 edited files                | 0.61 GB |           0.52 GB | 0.58 GB | 0.91 GB | 1.14 GB | 2.32 GB |
| MCP: start to first answer, without an index | 1.04 GB |           0.95 GB | 2.13 GB | 2.38 GB | 4.75 GB | 6.41 GB |

Run it again with `nice -n 15 bun run measure --everyday --max-load 10 --build 0.12.0`.

## Perf baseline (regression guardrail)

Independent of the consumer-facing scenarios above, the repo carries a **per-phase wall guardrail**. It times the current code against a base commit on the same machine. Wired during the [perf-triangulation rollout](./plans/perf-triangulation-rollout.md#what-shipped).

### Mechanism

1. `bun src/index.ts --full --performance` populates [`IndexPerformanceReport`](../src/application/types.ts) with `collect_ms` / `parse_ms` / `insert_ms` / `index_create_ms` / `bindings_ms` / `module_cycles_ms` / `re_export_chains_ms` / `heritage_ms` / `clones_ms` / `total_ms`, **`churn_ms`** (git churn ingest), and the time and peak memory of all other phases.
2. Setting `CODEMAP_PERFORMANCE_JSON=<path>` as well dumps that report as JSON to `<path>` after the run (no CLI flag added; env-var only). A run with nothing to index writes zeros for the phases that did not run.
3. [`scripts/check-perf-baseline.ts`](../scripts/check-perf-baseline.ts) (alias `bun run check:perf-baseline`) checks out the commit named in `fixtures/benchmark/perf-baseline.json` into a temporary git worktree and installs its dependencies (through `sfw` when it is on `PATH`). It then indexes that one tree with the base code and with your working copy, `CODEMAP_PERF_RUNS`× each, alternating which goes first. Last, it runs the current code the same number of times with nothing changed, and with clones off and on in fresh state directories. Your own `.codemap/` index is not touched.
4. It takes the **fastest** run of each side for `collect_ms`, `parse_ms`, `insert_ms`, `index_create_ms`, `bindings_ms`, `churn_ms` and `total_ms`. A phase fails when it is more than 25% **and** more than 10ms slower than the base. `total_ms` also covers work that has no row of its own, such as call resolution.
5. The clone rows compare **ratios**, not absolute times: `clones_time_ratio` is the median clones-on `total_ms` divided by the median clones-off `total_ms`, and `clones_db_ratio` is the median clones-on database size divided by the median clones-off database size. Each fails above its limit: 1.4× (40% slower or 40% larger), with `CODEMAP_PERF_CLONES_TIME_RATIO_MAX` / `CODEMAP_PERF_CLONES_DB_RATIO_MAX` to override. It also fails when any clones-on run has `clones_ms` 0 (the pass did not run) or when any clones run has no database file (size 0). The ratio uses medians so one stalled run cannot fail it; the absolute phase rows still use the fastest run.
6. The idle runs (`churn_idle_ms`) have a fixed limit instead: they fail when the fastest one spends more than 50ms in `churn_ms`, which means the idle path reads the git log again.
7. **Local / scheduled only.** Run it before perf-sensitive PRs; [`.github/workflows/perf-baseline.yml`](../.github/workflows/perf-baseline.yml) runs weekly and on `workflow_dispatch`. It needs the full git history. **Not** on the PR CI path.

### Why this is separate from `src/benchmark.ts`

| Surface                                  | Audience                       | Fixture                                            | Gate?                                         |
| ---------------------------------------- | ------------------------------ | -------------------------------------------------- | --------------------------------------------- |
| `bun run benchmark` (`src/benchmark.ts`) | Consumers — speedup claims     | `fixtures/minimal` (or `CODEMAP_BENCHMARK_CONFIG`) | Numbers not perf-gated; job is merge-blocking |
| `bun run check:perf-baseline`            | Maintainers — regression guard | This repo (self-index)                             | Local + weekly scheduled (not merge-blocking) |

The perf-baseline targets _this_ repo because (a) the bindings/cycles tail is only measurable on a tree with real cross-file edges, and (b) the audit triangulation's numbers were captured here.

### Tuning knobs

| Env var                              | Default            | Effect                                                 |
| ------------------------------------ | ------------------ | ------------------------------------------------------ |
| `CODEMAP_PERF_BASE`                  | the committed base | Any commit, tag or branch to compare against           |
| `CODEMAP_PERF_RUNS`                  | 5                  | Runs per side; 5 makes 20 full indexes and 5 idle runs |
| `CODEMAP_PERF_REGRESSION_PCT`        | 25                 | Percent over the base that fails the check             |
| `CODEMAP_PERF_NOISE_FLOOR_MS`        | 10                 | Slowdowns no larger than this are ignored              |
| `CODEMAP_PERF_IDLE_CHURN_MAX_MS`     | 50                 | Most `churn_ms` an idle run may spend                  |
| `CODEMAP_PERF_CLONES_TIME_RATIO_MAX` | 1.4                | Most clones-on/off full-index time ratio               |
| `CODEMAP_PERF_CLONES_DB_RATIO_MAX`   | 1.4                | Most clones-on/off database size ratio                 |

### Moving the base

The base stays put, so small slowdowns add up until one crosses the limit. After an intentional slowdown (schema bump, dependency upgrade, new indexing pass), merge it, then run this on an up-to-date `main` and commit the changed file:

```bash
bun run check:perf-baseline:update
```

It records `HEAD` as the new base and refuses a commit that is not on `origin/main`, because a squash merge would drop it. The base must be able to index itself with `--full --performance`.

### Clone detection cost

Measured on 2026-12-22 with codemap `0.11.7` (PR #489, commit `e02e778797294dadec9034184a30bad69780f92f`) on an Apple M4 Max (arm64), macOS 27.2.1 (26B131), Bun 1.5.0. Seven full and seven one-file incremental runs per mode, alternating clones off/on order; timing and DB-size values are medians, and peak RSS is from one full run per mode. Index time is `total_ms` from `--performance`; database size is `.codemap/index.db` plus WAL/SHM sidecars if present. Each incremental run appended a comment to one TypeScript file (`src/index.ts` for codemap, `packages/common/index.ts` for nest) against a state directory first built with a full index in that mode. `clones_ms` is only `persistCloneDetection`; tokenisation and stream-cache inserts sit in `parse_ms` / `insert_ms`.

| Repository               | Commit                                     | Indexed files | Mode       | Full ms | Full DB MB | Incremental ms | Incremental DB MB | `clones_ms` (full / incremental) | Peak RSS MB (off / on) |
| ------------------------ | ------------------------------------------ | ------------- | ---------- | ------: | ---------: | -------------: | ----------------: | -------------------------------- | ---------------------- |
| `stainless-code/codemap` | `e02e778797294dadec9034184a30bad69780f92f` | 1006          | clones off |    1991 |       70.8 |             15 |              70.8 | 0 / 0                            | 508.8 / 656.4          |
| `stainless-code/codemap` | `e02e778797294dadec9034184a30bad69780f92f` | 1006          | clones on  |    2377 |       89.9 |            278 |              89.8 | 256 / 263                        | 508.8 / 656.4          |
| `nestjs/nest`            | `4e115d6fcd8bf742a38488be06172f7efd478c3f` | 2727          | clones off |    7777 |      231.8 |           1227 |             231.8 | 0 / 0                            | 986.1 / 1430.5         |
| `nestjs/nest`            | `4e115d6fcd8bf742a38488be06172f7efd478c3f` | 2727          | clones on  |    8774 |      271.2 |           1835 |             271.1 | 526 / 600                        | 986.1 / 1430.5         |

| Repository               | Full time ratio | Full DB ratio | Incremental time ratio | Clone phase share (full / incremental) |
| ------------------------ | --------------: | ------------: | ---------------------: | -------------------------------------: |
| `stainless-code/codemap` |           1.194 |         1.268 |                 18.533 |                          10.8% / 94.6% |
| `nestjs/nest`            |           1.128 |         1.170 |                  1.496 |                           6.0% / 32.7% |

The budget is **1.4× full-index time and 1.4× database size** versus clones off on the same machine; the weekly perf baseline fails above either. On these runs the largest observed ratios were 1.194× time and 1.268× database size. The budget does not cover the time of an incremental run: the clone pass always runs over the whole token cache, so its time grows with the project.

How to repeat: check out the recorded commit of each repository, then run the loop below from this repository (on macOS; `/usr/bin/time -l` is used for peak RSS). Alternate off/on order by run number; the state directory is fresh for each full run, and its size is the sum of `index.db`, `index.db-wal`, and `index.db-shm`. For peak RSS, run one full index per mode under `/usr/bin/time -l` with a fresh state directory and read `maximum resident set size` (bytes) from stderr. For incremental, first build one off state directory and one on state directory with a full index, then append a comment to one file (`src/index.ts` for codemap, `packages/common/index.ts` for nest) before each run without `--full`, passing `--performance` and (for the on state) `--with-clones`; omitting `--with-clones` upgrades the run to a full rebuild.

```bash
git fetch origin refs/pull/489/head
git worktree add --detach "$TMPDIR/codemap-e02e7787" e02e778797294dadec9034184a30bad69780f92f
git init -q "$TMPDIR/nest"
git -C "$TMPDIR/nest" remote add origin https://github.com/nestjs/nest.git
git -C "$TMPDIR/nest" fetch -q --depth 1 origin 4e115d6fcd8bf742a38488be06172f7efd478c3f
git -C "$TMPDIR/nest" checkout -q FETCH_HEAD

for repo in "$TMPDIR/codemap-e02e7787" "$TMPDIR/nest"; do
  name=$(basename "$repo")
  for i in 1 2 3 4 5 6 7; do
    if [ $((i % 2)) -eq 1 ]; then first=off; second=on; else first=on; second=off; fi
    for mode in "$first" "$second"; do
      state="$TMPDIR/state-$name-$mode-$i"
      report="$TMPDIR/report-$name-$mode-$i.json"
      rm -rf "$state"
      CODEMAP_PERFORMANCE_JSON="$report" bun src/index.ts \
        --root "$repo" --state-dir "$state" --full --performance \
        $([ "$mode" = on ] && echo --with-clones)
      grep -E '"(total_ms|clones_ms)"' "$report"
      cat "$state/index.db" "$state/index.db-wal" "$state/index.db-shm" 2>/dev/null | wc -c
      rm -rf "$state"
    done
  done
  if [ "$repo" = "$TMPDIR/nest" ]; then target="packages/common/index.ts"; else target="src/index.ts"; fi
  for mode in off on; do
    state="$TMPDIR/state-$name-inc-$mode"
    rm -rf "$state"
    bun src/index.ts --root "$repo" --state-dir "$state" --full \
      $([ "$mode" = on ] && echo --with-clones)
  done
  for i in 1 2 3 4 5 6 7; do
    if [ $((i % 2)) -eq 1 ]; then first=off; second=on; else first=on; second=off; fi
    for mode in "$first" "$second"; do
      state="$TMPDIR/state-$name-inc-$mode"
      report="$TMPDIR/report-$name-inc-$mode-$i.json"
      printf '\n// benchmark %s %s\n' "$i" "$mode" >> "$repo/$target"
      CODEMAP_PERFORMANCE_JSON="$report" bun src/index.ts \
        --root "$repo" --state-dir "$state" --performance \
        $([ "$mode" = on ] && echo --with-clones)
      grep -E '"(total_ms|clones_ms)"' "$report"
      cat "$state/index.db" "$state/index.db-wal" "$state/index.db-shm" 2>/dev/null | wc -c
    done
  done
  rm -rf "$TMPDIR/state-$name-inc-off" "$TMPDIR/state-$name-inc-on"
  for mode in off on; do
    state="$TMPDIR/state-$name-mem-$mode"
    rm -rf "$state"
    /usr/bin/time -l bun src/index.ts --root "$repo" --state-dir "$state" --full \
      $([ "$mode" = on ] && echo --with-clones) 2> "$TMPDIR/time-$name-$mode.txt"
    grep 'maximum resident set size' "$TMPDIR/time-$name-$mode.txt"
    rm -rf "$state"
  done
done

git worktree remove --force "$TMPDIR/codemap-e02e7787"
rm -rf "$TMPDIR/nest"
```

### Why one machine

GitHub's `ubuntu-latest` runners differ too much for a stored timing. On one commit (`dc9f845b`), `total_ms` ran from 3,136 ([run 47935813870](https://github.com/stainless-code/codemap/actions/runs/47935813870)) to 5,876 ([run 50872149943](https://github.com/stainless-code/codemap/actions/runs/50872149943)). Inside one job, three runs can differ by 60% ([run 46523764709](https://github.com/stainless-code/codemap/actions/runs/46523764709): 3,451 to 5,513).

Load only adds time, so the check compares the fastest runs. Resampling the `total_ms` of 13 past jobs, the fastest of five runs crossed the 25% limit by chance about 0.04% of the time, and the median of five about 0.4%. A busy laptop is noisier: close other work or raise `CODEMAP_PERF_RUNS` before trusting a failure.

#### Where the index doesn't help

- **Full-text search by default** — the normal index does not store source text. Use grep/read for raw body searches, or opt in to FTS5 (`--with-fts` / `fts5: true`) when you need body matches joinable with structural tables.
- **Questions about code logic** — the index captures structure (names, types, locations), not semantics (what the code does)

### Fixtures

#### `fixtures/minimal/`

Small **private** package (not published) with intentional coverage of all indexed tables:

- **Symbols / imports / dependencies**: `usePermissions`, `~/api/client` path alias, `components/shop/*`, `utils/date`
- **Components**: `ShopButton` (JSX return) + `FormatPrice` (PascalCase non-component — validates detection heuristic)
- **CSS**: variables (`--color-brand`, `--spacing-md`), class selectors (`.container`, `.primary` in a `.module.css`), `@keyframes fadeIn`, `@import` edge
- **Markers**: `TODO` (in `notes.md`) + `FIXME` (in `consumer.ts`)

**Local:**

```bash
export CODEMAP_ROOT="$(pwd)/fixtures/minimal"
bun run dev --full
bun run benchmark
```

**CI:** the **Test** job runs `bun run test:agent-eval` after `test:golden` (probe/live scripts accept `--skip-index` when `.codemap/index.db` already exists — see `run-probes.ts`; typically ~1–2 min combined); **Benchmark (fixture)** indexes the same corpus and runs `bun run benchmark`.

### Agent eval harness

Dev-only A/B harness in [`scripts/agent-eval/`](../scripts/agent-eval/) (not shipped in npm). **Probe** and **live** arms share `AGENT_EVAL_MODE`; **log** comparison is separate (see below).

| Mode                | Flag / env              | MCP-on arm                                                                                                           |
| ------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Probe** (default) | `AGENT_EVAL_MODE=probe` | `queryRows` (one simulated query per probe)                                                                          |
| **Live**            | `AGENT_EVAL_MODE=live`  | `handleQuery` / `handleQueryRecipe` via transport-agnostic handlers; defaults `CODEMAP_MCP_TOOLS=query,query_recipe` |

**Log comparison** (orthogonal to `AGENT_EVAL_MODE` — do not set `AGENT_EVAL_MODE=log`):

| Mode    | Env / CLI                                                              | MCP-on arm                                          |
| ------- | ---------------------------------------------------------------------- | --------------------------------------------------- |
| **Log** | `AGENT_EVAL_LOG_ON` + `AGENT_EVAL_LOG_OFF` (or `compare-live-logs.ts`) | Parses exported MCP-on vs MCP-off agent transcripts |

**Eval layers** (dual-agent provisional findings: [§ Dual-agent study](#dual-agent-study-codemap-self-index-provisional) below):

| Layer          | MCP-on                         | MCP-off / baseline                         | In CI today?                                                                  |
| -------------- | ------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------- |
| **Probe**      | `queryRows`                    | Simulated glob → read × N → grep           | Yes (`test:agent-eval`)                                                       |
| **Live**       | MCP handlers                   | Same traditional arm                       | Yes (smoke in `test:agent-eval`)                                              |
| **Log**        | Parsed MCP-on export           | Parsed MCP-off export                      | Parser smoke only (`test:agent-eval` on sample logs); no CI on ad-hoc exports |
| **Dual-agent** | Live MCP tools in an LLM agent | Same tasks; MCP/`codemap query` prohibited | No (research only)                                                            |

**Probe** and **live** index the fixture, then compare MCP-on against a simulated **MCP-off** arm (`glob` → `read` × N → `grep`). **Log** mode is orthogonal to `AGENT_EVAL_MODE`: it compares two exported session logs via `compare-live-logs.ts`. The traditional arm models **naive** discovery; a skilled grep-only agent may match MCP on simple lookups — see [§ Dual-agent study](#dual-agent-study-codemap-self-index-provisional) finding #1.

Probe **prompts and SQL/recipe** reuse [golden scenarios](../fixtures/golden/scenarios.json) via `goldenId` (override with `--scenarios` / `AGENT_EVAL_SCENARIOS` when using an external corpus); probe definitions live in [`scripts/agent-eval/scenarios.json`](../scripts/agent-eval/scenarios.json) (override with `--probes` / `AGENT_EVAL_PROBES`). The MCP-off **traditional** regex/globs in each probe approximate naive file discovery (not byte-identical to golden SQL).

**One-command local run:**

```bash
bash scripts/agent-eval/run-arms.sh
# default: probe mode → .agent-eval/comparison.json

AGENT_EVAL_MODE=live bash scripts/agent-eval/run-arms.sh
# live MCP handlers (query + query_recipe)

AGENT_EVAL_PRINT_SUMMARY=1 bash scripts/agent-eval/run-arms.sh
# append markdown summary table to stdout

bun scripts/agent-eval/print-comparison-summary.ts .agent-eval/comparison.json
```

**Log capture (local, no real agent export):** generate entries-style MCP-on/off transcripts from live handlers + the traditional probe, then compare. Synthetic MCP-off logs omit read `tool_result` payloads — log-mode token totals undercount vs probe/live arms; use those arms for payload-inclusive estimates.

```bash
bun scripts/agent-eval/capture-real-sessions.ts
# → .agent-eval/sessions/real-mcp-on.json, real-mcp-off.json

AGENT_EVAL_LOG_ON=.agent-eval/sessions/real-mcp-on.json \
AGENT_EVAL_LOG_OFF=.agent-eval/sessions/real-mcp-off.json \
bash scripts/agent-eval/run-arms.sh
# still runs probe/live first, then compares logs

AGENT_EVAL_CAPTURE=1 bash scripts/agent-eval/run-arms.sh
# capture + compare after probe/live (honors fixture/probes/scenarios env)
```

Log-only (no probe/live): run `capture-real-sessions.ts`, then `compare-live-logs.ts` directly.

Environment overrides: `AGENT_EVAL_OUTPUT`, `AGENT_EVAL_FIXTURE_ROOT`, `AGENT_EVAL_SCENARIOS`, `AGENT_EVAL_PROBES`, **`AGENT_EVAL_MODE`** (`probe` | `live`), **`AGENT_EVAL_RUNS`**, **`AGENT_EVAL_LOG_ON`**, **`AGENT_EVAL_LOG_OFF`**, **`AGENT_EVAL_LOG`**, **`AGENT_EVAL_LOG_OUTPUT`**, **`AGENT_EVAL_CAPTURE`**, **`AGENT_EVAL_SESSION_DIR`**, **`AGENT_EVAL_SKIP_INDEX`**, **`AGENT_EVAL_PRINT_SUMMARY`**. **`AGENT_EVAL_RUNS`** (or `--runs`) repeats each probe and **averages** `wallMs`, `estTokens`, `resultCount`, and `toolCallCount` (rounded; `estTokens` re-ceiled after averaging); `toolSequence` stays from the first run. **`--skip-index`** on `run-probes.ts` / `run-arms.sh` skips a full reindex when `.codemap/index.db` already exists (CI smoke reuses the index left by `test:golden`); capture mirrors that when `AGENT_EVAL_SKIP_INDEX=1` (set automatically by `AGENT_EVAL_CAPTURE=1` when the index exists). **Log comparison:** `AGENT_EVAL_LOG_ON` + `AGENT_EVAL_LOG_OFF` write `.agent-eval/log-comparison.json` (override path with `AGENT_EVAL_LOG_OUTPUT`) and print a summary. Optional single-log parse: `AGENT_EVAL_LOG=path/to/export.json bash scripts/agent-eval/run-arms.sh`.

**Metrics (per scenario and summary):** tool-call sequence + count, wall time, estimated tokens (`chars / 4` on prompt + payload). Probe MCP-on counts resolved SQL + bind values + JSON rows; live MCP-on counts tool name + args + handler JSON payload (recipe probes use `query_recipe`, not `query` — tool counts differ from probe mode). MCP-off includes bytes read + grep hits. Log mode also counts assistant output chars from exports. Per-arm `success` (non-empty results) plus `scenarioSuccess` when both arms succeed in probe/live. Results stay local JSON — no telemetry upload (benchmark harness floor).

**Methodology notes:**

- **Probe mode** is deterministic (no LLM): it measures structural cost of indexed SQL vs traditional file scan on the same corpus. Use it for regression guardrails and fixture tuning.
- **Live mode** dispatches the same golden tasks through `handleQuery` / `handleQueryRecipe` (transport-agnostic MCP handlers) with a minimal `CODEMAP_MCP_TOOLS` allowlist — closer to real MCP round-trips without an LLM in the loop.
- **Log mode** parses exported agent transcripts (entries / messages / line formats) from separate MCP-on vs MCP-off sessions. Token estimates include tool `args` / `arguments` payloads, assistant output, and structured `content` part arrays where present; `wallMs` sums per-entry timings when exported.
- In-repo fixtures beyond minimal: point `AGENT_EVAL_FIXTURE_ROOT` at an indexed tree and pass matching `--scenarios` / `--probes`. Optional **`workflow_dispatch`** on [`.github/workflows/agent-eval-external.yml`](../.github/workflows/agent-eval-external.yml) supports repo-relative fixture paths + scenario/probe overrides (default: `fixtures/minimal`). When `fixture_root` is `fixtures/minimal`, the workflow runs `test:golden` first; other paths rely on an existing index or a full harness reindex (golden `setup` steps run after index when declared in scenarios JSON). Uploads `.agent-eval/comparison.json` only (not log comparison). Named external repos (zod, fastify) with published numbers remain the [roadmap backlog](./roadmap.md#backlog) item — clone and index locally first.

**Pinned sample (`fixtures/minimal`, live mode, 2026-05-26, 3-probe subset):** reproduce with `AGENT_EVAL_MODE=live AGENT_EVAL_PRINT_SUMMARY=1 bash scripts/agent-eval/run-arms.sh` (pass `--probes` to limit; full set in [`scripts/agent-eval/scenarios.json`](../scripts/agent-eval/scenarios.json)). `runs=1`, all scenarios ok:

| Scenario                     | MCP-on tools | MCP-off tools | MCP-on est. tokens | MCP-off est. tokens |
| ---------------------------- | ------------ | ------------- | ------------------ | ------------------- |
| `symbol-usePermissions`      | 1            | 25            | 53                 | 2,591               |
| `dependencies-from-consumer` | 1            | 25            | 173                | 2,697               |
| `find-call-sites`            | 1            | 25            | 375                | 2,667               |
| **Totals**                   | **3**        | **75**        | **601**            | **7,955**           |

Numbers are stable for a given fixture + schema; re-run locally after intentional schema or probe changes.

#### Dual-agent study (codemap self-index, provisional)

Exploratory runs on the **codemap repo** index (not `fixtures/minimal`) — four structural tasks, MCP-on vs MCP-forbidden (grep/read/shell only). Not pinned in CI; methodology caveats apply.

| Task                                                       | MCP-on                             | MCP-off                       | Verdict                                      |
| ---------------------------------------------------------- | ---------------------------------- | ----------------------------- | -------------------------------------------- |
| Call path `createCodemap` → `resolveStateDir`              | 2 hops, 1 MCP call                 | Same path, 8 tools            | Tie on answer; MCP cheaper                   |
| Transitive dependents of `src/db.ts` (depth 4)             | **132 files**                      | 124–133 (scope-dependent)     | MCP exact; grep approximate                  |
| Rename preview `resolveStateDir` → `resolveStateDirectory` | **8 code files** (21 binding refs) | 11 files (+ docs, comments)   | MCP matches `rename-preview` scope           |
| Upstream callers of `resolveStateDir` (2 hops)             | **28 symbols**, 6 depth-1          | ~28 (text-inferred), 23 tools | Similar count; MCP 1 call, higher confidence |

**Structural cost (same session):** MCP-on ~6 MCP calls (+ schema reads), ~38 KB payload; MCP-off ~37 tools (21 grep, 13 read, 3 shell), ~85 KB.

**Provisional findings:**

1. **Naive discovery vs skilled grep** — harness MCP-off models glob→read→grep. Skilled targeted grep can tie MCP on tool count for simple symbol/import/call-site lookups.
2. **Graph questions favor MCP** — transitive deps, impact, trace, rename-preview: indexed answers in 1–2 calls; grep chains cost more and often report medium confidence.
3. **Token estimate nuance** — recipe payloads with `actions` metadata can make MCP **larger** than grep on simple tasks; MCP still wins on correctness (resolved edges, column-precise call sites, binding kinds).
4. **Dual-agent > simulation** — hand-waving grep token math understates real agent cost (re-reads, shell graph scripts, scope ambiguity).
5. **Not an LLM eval** — layers measure **structural tool cost** and answer alignment with the index, not model reasoning quality or task success rate.

**Limitations:** corpus-dependent (minimal fixture magnifies MCP-off read fan-out); re-run after `SCHEMA_VERSION` or fixture changes; log mode omits full read payloads unless exports include them.

**Follow-up:** scripted dual-agent harness + external fixture CI — [roadmap § Backlog](./roadmap.md#backlog) (`Scripted dual-agent harness`, `Falsifiable benchmark CI`).

**Correctness (golden queries):** `bun run test:golden` indexes `fixtures/minimal`, runs declared **`setup`** steps when present (e.g. coverage ingest), then runs SQL against [fixtures/golden/scenarios.json](../fixtures/golden/scenarios.json) and compares to [fixtures/golden/minimal/](../fixtures/golden/minimal/). See [golden-queries.md](./golden-queries.md). Refresh goldens after intentional fixture or schema changes: `bun scripts/query-golden.ts --update`.

**Tier B (local tree, not in default CI):** `bun run test:golden:external` (or `bun scripts/query-golden.ts --corpus external`) indexes **`CODEMAP_ROOT`**, **`CODEMAP_TEST_BENCH`**, or **`--root`**, loads [fixtures/golden/scenarios.external.json](../fixtures/golden/scenarios.external.json) if present else [scenarios.external.example.json](../fixtures/golden/scenarios.external.example.json), and writes/compares goldens under `fixtures/golden/external/` (gitignored). Use **`match`** in scenarios for subset checks (`minRows`, `everyRowContains`); use **`budgetMs`** with optional **`--strict-budget`** for perf warnings. Do not commit proprietary paths or goldens from private apps.

Scenario titles in the [benchmark scenarios table](#scenarios) describe latency fixtures; **agent-eval probes** are separate — [`scripts/agent-eval/scenarios.json`](../scripts/agent-eval/scenarios.json) (coverage rules in [testing-coverage.md](./testing-coverage.md)). **Indexed row counts** on the fixture are stable for a given schema. A larger second fixture is optional — see [roadmap.md](./roadmap.md).
