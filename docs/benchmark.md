# Benchmarking & external project roots

**Index:** [README.md](./README.md) · **Why an index:** [why-codemap.md](./why-codemap.md)

**Pick the row that matches what you need:**

| You want to…                                                                                                                                             | Read                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Point Codemap at another directory** (large app clone, QA target) while hacking in **this** repo — `CODEMAP_*`, `.env`, where `.codemap/index.db` goes | [§ Indexing another project](#indexing-another-project)                           |
| **Check that a change makes no job slower**, as every pull request does                                                                                  | [§ The check for time and memory](#the-check-for-time-and-memory)                 |
| **Measure time and peak memory of a full index** on six repositories, or compare two builds of codemap                                                   | [§ Full index of six repositories](#full-index-of-six-repositories)               |
| **Measure the everyday jobs** on the same repositories: lookups, updates, the MCP server                                                                 | [§ Everyday jobs on the six repositories](#everyday-jobs-on-the-six-repositories) |
| **A/B agent eval** — probe, live MCP, and log comparison on fixed probes                                                                                 | [§ Agent eval harness](#agent-eval-harness)                                       |

---

## Indexing another project

Develop Codemap in **this repository** but index a **different tree** (e.g. another clone). That project does **not** need Codemap as a dependency.

**Precedence:** `--root <path>` (CLI) → **`CODEMAP_ROOT`** → [the project around the current folder](https://stainless-code.com/codemap/reference/cli#which-folder-is-the-project).

**Day-to-day (Cursor on this repo):**

1. Copy [`.env.example`](../.env.example) to **`.env`** here (gitignored).
2. Set **`CODEMAP_ROOT`** to the **absolute path** of the project to index.

[Bun](https://bun.sh) loads `.env` from the current working directory when you run `bun src/index.ts`, so the index targets that tree without passing `--root` each time.

**One-off:**

```bash
CODEMAP_ROOT=/absolute/path/to/your-app bun src/index.ts --full
```

**Where `.codemap/index.db` lives:** defaults to **`<indexed-project-root>/.codemap/index.db`**, not inside the Codemap repo. The codemap-managed `<state-dir>/.gitignore` reconciler ignores it automatically on first boot; no manual `.gitignore` edits needed.

**Agents:** Work in the **stainless-code/codemap** window with [`.agents/rules/codemap.md`](../.agents/rules/codemap.md) and the [skill](../.agents/skills/codemap/SKILL.md). Queries resolve against whatever **`CODEMAP_*`** / **`--root`** selected.

---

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
- **Memory** is the resident memory of codemap and its child processes together. Codemap’s own memory is sampled every 100 ms, and child processes are added every 500 ms. Worker threads are part of the main process. Child processes need a usable `ps`, as on macOS and most Linux systems. Without one (Windows, BusyBox) the phases count the main process only, and a build without a memory report shows `–`. Memory that two processes share is counted twice, and a peak shorter than 100 ms (500 ms for child processes) can be missed.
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

1. **First lookup without an index:** a function by its name, with the recipe `find-call-sites` for its callers and then, again without an index, with `codemap show`.
2. **A full index,** with clones and then without.
3. **On the finished index:** `show`, `impact` (direct callers) and the recipe `fan-in`, which reads the whole repository. First from the command line, then from one running MCP server. The server's time to its first answer counts from the start of its process.
4. **Updates:** `codemap` after one edited file that many others import, a query after that edit was committed, and `codemap` after 100 more edited files.
5. **A base:** `gate --base HEAD` with those 100 edited files. The first one makes the index of the base commit, the second one uses it again.
6. **The MCP server without an index,** from its start to the first right answer.

- **Checking for changes:** `query` first looks for changed files, on the command line and in the server. `show` and `impact` answer from the finished index as it is, so their times contain no such check.
- **Edits** are the same in every run: a small function at the end of the same files. The clone is reset afterwards.
- **Answers are checked.** A wrong or empty one fails the run and names the job. The known answers are in [`fixtures/benchmark/repositories.json`](../fixtures/benchmark/repositories.json), for the pinned commits, and were not taken from codemap: the place of a definition was read in the source, and the importers of a file were counted from the import lines. For `impact`, `git grep` counts the calling files during the run. An update and the gate must list exactly the edited files.
- **Pick a new symbol with care** when a commit moves: only one definition, and callers that `git grep` finds in code files. `impact` lists callers by name, so callers with the same name, such as two test files that call at the top level, show up as one.
- **Git history:** the clone of n8n has its full history for these jobs (30,311 commits, a download of about 700 MB). The others have one commit, so their query after a commit reads almost no history.
- **Memory** of a command is the highest of the samples and what the system reports for its process. Between two questions to a running server it is the server's.

### Codemap 0.12.0, everyday jobs

Version 0.12.0 from npm, measured on 2026-12-23 on the same machine as [the full index](#codemap-0120): Apple M4 Max, Node 24.22.3. Five runs for the first four repositories, three for n8n and vscode; median (lowest–highest). The load average before each run was below 10, and codemap ran with `nice -n 15`. The jobs were a little different then: 200 edited files instead of 100, no full index and no gate, and the one edited file was the one with the looked-up function.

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

## Numbers on the website

Every number on the website and in the README that says how fast or how good Codemap is has a line here. Without a line, it goes.

| Number                                                                                                                                                                                                                                                                                                               | Where                                                                                                                                    | Source                                                                                                                                                                                                                                                                                                                                                                                                                                 | Version      | Date       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------- |
| All numbers of the pins: 484 callers of `hashContent` (38 directly, 446 through others, 94 without a pin), 59 of 354 test files, 337 declarations changed, 553 new and 49 gone since 0.16.0, 332 exports, 1 function, and the callers of each pin. In the example below: 79 calls in 27 files, 13 of them test files | [Home](../apps/docs/pages/_home/Pins.astro)                                                                                              | [`wall-data.ts`](../apps/docs/scripts/wall-data.ts) runs the commands that the page shows, in a clone of this repository at the tag of 0.17.0 (`711d023`), and compares the callers of all 6,101 names with `codemap impact`. The 354 are the files in the index whose name ends in `.test.` and an extension. The example is the answer of `codemap impact hashContent --direction up` in the same clone                              | 0.17.0       | 2026-12-28 |
| 760 lines, 3223 functions, 163 importers, 4200 lines, 56468 calls of which 21335 unresolved                                                                                                                                                                                                                          | [Tenets](../apps/docs/content/concepts/tenets.mdx)                                                                                       | The commands on that page, in a clone of the tag `@stainless-code/codemap@0.13.1` without `node_modules`                                                                                                                                                                                                                                                                                                                               | 0.17.0       | 2026-12-28 |
| The first question takes 3 seconds on a project of about 1,000 files                                                                                                                                                                                                                                                 | [Introduction](../apps/docs/content/start/introduction.mdx)                                                                              | excalidraw at `c2afe49`, 1,039 indexed files. Apple M4 Max, Node 24.22.3. `impact bumpVersion --direction up --depth 1`: three runs without an index (2.97 to 2.99 s), with `/usr/bin/time`                                                                                                                                                                                                                                            | 0.17.0       | 2026-12-28 |
| Eight functions call `bumpVersion`                                                                                                                                                                                                                                                                                   | [Quickstart](../apps/docs/content/start/quickstart.mdx)                                                                                  | excalidraw at `c2afe49`, `impact bumpVersion --direction up --depth 1`                                                                                                                                                                                                                                                                                                                                                                 | 0.17.0       | 2026-12-28 |
| `mutateElement` is on 269 lines, four things have the name, one of them has 27 callers                                                                                                                                                                                                                               | Introduction                                                                                                                             | excalidraw at `c2afe49`: `rg -w mutateElement -g '*.ts' -g '*.tsx'`, `show mutateElement`, and `impact` with `--in packages/element/src/mutateElement.ts --direction up --depth 1`                                                                                                                                                                                                                                                     | 0.17.0       | 2026-12-27 |
| 760 lines                                                                                                                                                                                                                                                                                                            | Introduction                                                                                                                             | As for the tenets, above                                                                                                                                                                                                                                                                                                                                                                                                               | 0.17.0       | 2026-12-28 |
| Times, hits and results of agents next to other tools                                                                                                                                                                                                                                                                | [Compare](../apps/docs/content/compare.mdx)                                                                                              | The page says how each number was measured and how to repeat it                                                                                                                                                                                                                                                                                                                                                                        | after 0.15.0 | 2026-12-27 |
| The numbers in the examples of the guides, such as 90 of 735 test files                                                                                                                                                                                                                                              | [Guides](../apps/docs/content/guides)                                                                                                    | Each page names the command, the project and the commit: excalidraw at `c2afe49` and `a97628b`, nest at `80e3d50`. The coverage in Risky code is from all tests of excalidraw with Vitest 3.0.6 and V8, where 1 of 3,388 tests failed. It is from 0.16.0. The 735 are the files with a test in them: `SELECT count(DISTINCT file_path) FROM test_suites`. The view `test_files` has 786, because it counts every file in a test folder | 0.17.0       | 2026-12-28 |
| Two gates in about 3.5 seconds; 3.5 s and 1.3 GB without an index, 0.9 s and 0.11 GB with one of the base branch, 150 MB                                                                                                                                                                                             | [Fail a pull request](../apps/docs/content/guides/gates.mdx), [GitHub Action settings](../apps/docs/content/reference/github-action.mdx) | excalidraw at `480f87bf2`, 1,030 indexed files, with the config of `gate --init --write` committed as `main`, and a branch with one changed file. Apple M4 Max, Node 24.22.3. `gate --base main` with `/usr/bin/time -l`: four runs without an index (3.26 to 3.56 s), three with that of `main` and no base index (0.85 s)                                                                                                            | 0.17.0       | 2026-12-28 |

The time of the SQL inside SQLite is below a millisecond for many lookups. Don't quote it: it leaves out the start of the command and the check for changed files.

## The check for time and memory

`bun run measure <repository> --check <commit>` compares `dist/index.mjs` with a commit on the same machine and ends with exit code 1 when a job got slower, needs more memory or writes a larger index. It runs in two places:

| Where                                                                                  | Base             | Repository        |
| -------------------------------------------------------------------------------------- | ---------------- | ----------------- |
| Every pull request, job **Time and memory** in [`ci.yml`](../.github/workflows/ci.yml) | the base commit  | typescript-eslint |
| Every week and by hand, [`speed.yml`](../.github/workflows/speed.yml)                  | the last release | n8n and vscode    |

```bash
bun run build
bun run measure typescript-eslint --check origin/main --runs 6
```

- **Base:** the commit is built in the temporary folder, with its own dependencies. The two builds take turns, and the one that goes first alternates.
- **Change:** each run of the new build is compared with the run of the base next to it, and the median of these changes counts. So neither one disturbed run nor a machine that gets slower over time decides.
- **Jobs:** a full index, `show`, `impact`, the recipe `fan-in`, an update after one edited file that many others import, an update after 100 edited files, and the first and the second `gate --base`. They are part of [the everyday jobs](#everyday-jobs-on-the-six-repositories), so their answers are checked too. Short jobs run four times in each run.
- **Time** is the CPU time of the command and its child processes. Of the four calls of a short job, the fastest counts.
- **Memory** is the peak that the system reports for the process. Of the four calls of a short job, the median counts.
- **The size of the index** is `index.db` alone after a full index, without `index.db-wal`. It is the same in every run, byte for byte, so nothing repeats it.
- **A job over its limit** is measured again, only this job, in ten new runs of each build that take turns (`--repeats`). Only the new runs count, for its time and its memory, whatever they show, and there is no third try. With more than three jobs over their limits, chance isn't the reason, so nothing is repeated. Each build keeps the index of its last run for this, so a short job doesn't wait for a new full index.
- **The result** is a table with the number of runs behind each value, and one line for each job that got worse: by how much, the limit, for a full index the phase that grew most, and what to do when it is wanted. The time of a single phase has no limit: before a release, compare the phases by hand with [`bun run measure`](#full-index-of-six-repositories).

The weekly run opens the issue “Speed check against the last release fails” with the table, updates it while it is open, and closes it after a green run on `main`. Before a release, start it by hand: [packaging.md § Releases](./packaging.md#releases).

### Limits

All limits are in [`fixtures/benchmark/speed-limits.json`](../fixtures/benchmark/speed-limits.json). To accept a slowdown that is wanted, add an entry in the same pull request. The job has the name from the table, and the reason is for the reviewer. The check stops when the file has an unknown key or job, a number that isn't above 0, or no reason.

```json
"accepted": [{ "job": "Full index", "cpu_percent": 12, "reason": "#123: a new table for call sites" }]
```

`memory_percent` and `index_size_percent` work the same way. The size belongs to the job “Full index”.

The number is added to the limit of that job. It counts only against a base that doesn't have the same entry. So it covers this pull request, and the weekly run until the next release, but no later pull request. Empty the list after a release.

### Why these measures

Measured on 2026-12-26 on GitHub's `ubuntu-latest`, always with the same code on both sides:

- **Counted instructions** (`perf stat`) stayed within 0.5 %, but only 3 of 10 runners have the counter.
- **Wall-clock time** differed by up to 4.2 %, and it also counts waiting for the disk and for other processes.
- **CPU time and memory**, in the form described above, are what the check uses, next to the size of the index.

The change that six runs of each side show in the eight jobs on typescript-eslint, lowest to highest. Here the fastest run of each side was compared, not yet the runs next to each other:

| Deliberate change | Repeated | CPU time          | Peak memory        |
| ----------------- | -------: | ----------------- | ------------------ |
| none              | 10 times | −4.0 % to +2.8 %  | −2.7 % to +1.9 %   |
| about 10 % slower | 12 times | +3.8 % to +15.3 % |                    |
| 15 % more memory  | 10 times |                   | +12.5 % to +17.9 % |

So the limits are 5 % for time and 8 % for memory.

On n8n and vscode two runs of each build are enough to find a suspect: in four comparisons without a change, CPU time differed by −4.2 % to +2.8 % and memory by −7.9 % to +2.2 %. One comparison took about 25 minutes for each repository.

A comparison with stored numbers would not work: the same full index took between 4.1 s and 9.6 s, depending on the runner that GitHub gives out.

How the repeat decides comes from 56 runs of each side with the same code, measured on 2026-12-27 on an Apple M1 that other work kept busy (load average 17 to 50, 8 cores). They cover the seven jobs after the full index on typescript-eslint. The rule was applied to every row of neighbouring runs in them, and for a slower build the times of one side were multiplied:

| CPU time of one job | Over the limit in 6 runs | Over the limit in 10 new runs | The check fails, 6 runs then 10 | The check fails, 2 runs then 10 |
| ------------------- | -----------------------: | ----------------------------: | ------------------------------: | ------------------------------: |
| unchanged           |                      5 % |                         0.3 % |                           0.0 % |                           0.0 % |
| 6 % slower          |                     60 % |                          70 % |                            41 % |                            41 % |
| 8 % slower          |                     83 % |                          95 % |                            78 % |                            68 % |
| 10 % slower         |                     95 % |                        99.7 % |                            94 % |                            85 % |

A build that really does more work did worse than this table on the same machine. Its `impact` was built to use 10 % more CPU time and measured 7.6 % more over 80 runs of each side. Ten new runs were over the limit in 62 of 71 rows, and six runs then ten failed the check in 42 of 65.

Comparing the fastest run of each side instead sent 16 % of the unchanged jobs into a repeat, and found 83 % of the 10 % slowdowns in six runs. A slowdown close to the limit is a coin toss with any rule. GitHub's machines are quieter: in seven pull requests of 2026-12-26 and 2026-12-27, no job was over the limit (−3.6 % to +3.0 %).

The size of the index was the same to the byte in eight full indexes of typescript-eslint and in three each of cal.com and webpack. So its limit of 2 % is not there for noise: it only lets small growth pass without an entry.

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

The budget is **1.4× full-index time and 1.4× database size** versus clones off on the same machine. No automatic check covers it: before a release, compare “Full index with clones” with “Full index” in [the everyday jobs](#everyday-jobs-on-the-six-repositories) by hand, and the size of the index with the loop below. On these runs the largest observed ratios were 1.194× time and 1.268× database size. The budget does not cover the time of an incremental run: the clone pass always runs over the whole token cache, so its time grows with the project.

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

#### Where the index doesn't help

- **A text in the files** — the index does not store whole files. Use `codemap search`, which reads the files.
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
```

**CI:** the **Test** job runs `bun run test:agent-eval` after `test:golden` (probe/live scripts accept `--skip-index` when `.codemap/index.db` already exists — see `run-probes.ts`; typically ~1–2 min combined).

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
3. **Token estimate nuance** — recipe payloads with `actions` metadata (on every row when this was measured) can make MCP **larger** than grep on simple tasks; MCP still wins on correctness (resolved edges, column-precise call sites, binding kinds).
4. **Dual-agent > simulation** — hand-waving grep token math understates real agent cost (re-reads, shell graph scripts, scope ambiguity).
5. **Not an LLM eval** — layers measure **structural tool cost** and answer alignment with the index, not model reasoning quality or task success rate.

**Limitations:** corpus-dependent (minimal fixture magnifies MCP-off read fan-out); re-run after `SCHEMA_VERSION` or fixture changes; log mode omits full read payloads unless exports include them.

**Follow-up:** scripted dual-agent harness + external fixture CI — [roadmap § Backlog](./roadmap.md#backlog) (`Scripted dual-agent harness`, `Falsifiable benchmark CI`).

**Correctness (golden queries):** `bun run test:golden` indexes `fixtures/minimal`, runs declared **`setup`** steps when present (e.g. coverage ingest), then runs SQL against [fixtures/golden/scenarios.json](../fixtures/golden/scenarios.json) and compares to [fixtures/golden/minimal/](../fixtures/golden/minimal/). See [golden-queries.md](./golden-queries.md). Refresh goldens after intentional fixture or schema changes: `bun scripts/query-golden.ts --update`.

**Tier B (local tree, not in default CI):** `bun run test:golden:external` (or `bun scripts/query-golden.ts --corpus external`) indexes **`CODEMAP_ROOT`** or **`--root`**, loads `fixtures/golden/scenarios.external.json` if present else [scenarios.external.example.json](../fixtures/golden/scenarios.external.example.json), and writes/compares goldens under `fixtures/golden/external/` (gitignored). Use **`match`** in scenarios for subset checks (`minRows`, `everyRowContains`); use **`budgetMs`** with optional **`--strict-budget`** for perf warnings. Do not commit proprietary paths or goldens from private apps.

**Agent-eval probes** are in [`scripts/agent-eval/scenarios.json`](../scripts/agent-eval/scenarios.json) (coverage rules in [testing-coverage.md](./testing-coverage.md)). **Indexed row counts** on the fixture are stable for a given schema. A larger second fixture is optional — see [roadmap.md](./roadmap.md).
