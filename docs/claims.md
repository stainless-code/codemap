# What our texts claim, and what proves it

Every sentence with a number, a comparison, or a word such as "all", "never", "only" or "nothing" in the [README](../README.md), on the [home page](../apps/docs/pages/index.astro) and on the [comparison page](../apps/docs/content/compare.mdx) has a row here. **Change a claim, change its row.** Without proof, say it as it is or take it out.

A row is the proof, and below it the sentences as they stand in the text. `…` is a value that comes from the data of the page. The words in quotes after a link are in that file, mostly the name of a test. `bun run docs:content` fails when a sentence has no row, when a row's sentence is gone, or when a file, heading or test is gone. It can't judge whether the proof is good, and it doesn't see a claim without such a word ("it tells you when a caller is missing"). That is for the review.

## README

- Each rule in [Tenets](../apps/docs/content/concepts/tenets.mdx) has a command to repeat, and its numbers are in [the benchmark](./benchmark.md#numbers-on-the-website)
  - the [tenets](https://stainless-code.com/codemap/concepts/tenets) say what it does and doesn't do, with an example for each.
- One query each in [the golden scenarios](../fixtures/golden/scenarios.json) "symbol-usePermissions", "importers-of-file", "components-no-false-positives", "css-variables", "deprecated-symbols"
  - Structural questions answered with **one query** — symbol definitions, import direction, components, CSS tokens, `@deprecated` symbols, and more.
- [`cli.test.ts`](../src/cli.test.ts) "flags Node below 22.14.0 with one line, spares newer and Bun", and `engines` in [`package.json`](../package.json) ">=1.0.31"
  - With npm or Bun — the installed `codemap` command runs on Node **`>=22.14.0`**, and on Node 23 from **`23.6.0`** on.
  - With only Bun (**`>=1.0.31`**), run `bunx @stainless-code/codemap` instead:
- [`smoke.sh`](../scripts/standalone/smoke.sh) starts each archive with "env -i PATH=/usr/bin:/bin", and the archive has its own Node
  - Or with the standalone installer — no Node or Bun needed.
- [`standalone.yml`](../.github/workflows/standalone.yml) "PowerShell installer tests (PowerShell 7)", "PowerShell installer tests (Windows PowerShell 5.1)"
  - `install.ps1` needs Windows PowerShell 5.1 or PowerShell 7.
- [`cmd-query-ephemeral.test.ts`](../src/cli/cmd-query-ephemeral.test.ts) "creates no state dir when none exists", "answers recipe rows and writes nothing"
  - This command writes nothing into your project:
  - in memory, writes nothing into the project
  - answer from an in-memory index, writing nothing under .codemap/.
- [`api-ephemeral.test.ts`](../src/api-ephemeral.test.ts) "a persistent runtime cannot switch to ephemeral mode", "a later createCodemap() without ephemeral cannot leave ephemeral mode"
  - one process cannot hold both an on-disk and an in-memory handle.
- [`codemap` on npm](https://www.npmjs.com/package/codemap)
  - The npm package `codemap` without the `@stainless-code` prefix is another project.

- [Languages and limits](../apps/docs/content/start/languages-and-limits.mdx#file-type-by-file-type) says it for each file type; [`script-parts.test.ts`](../src/script-parts.test.ts) reads Vue, Svelte, Astro and MDX
  - Today: TypeScript, JavaScript and CSS. In Vue, Svelte, Astro and MDX files it reads the imports. In other files, such as Python or SCSS, `codemap search` finds a text.
- [`text-search-choice.test.ts`](../src/application/text-search-choice.test.ts) "of more hits it is 50 in code, 10 in tests and 10 in other files", [`text-search-format.test.ts`](../src/application/text-search-format.test.ts) "a choice says how many lines there are, what is missing and how to get it"
  - shows the lines with it, and the function around them if it knows one. Of many hits it shows a choice, and says how many there are.

## Home

- [`wall-data.ts`](../apps/docs/scripts/wall-data.ts) runs the commands of the page and compares the callers of every name with `codemap impact`, last on the date in [the benchmark](./benchmark.md#numbers-on-the-website)
  - … Beside it, a block of steel pins, one for each function and class of Codemap, and the answer: … callers of ….
  - A block of steel pins, one for each function and class of Codemap. The callers of … stand up in blue.
  - … steel pins, one for each function and class of Codemap.
  - This is Codemap’s own code, version …. Each pin is one of its … functions and classes.
  - Press one to ask about it.
  - Every pin has an address
  - of … test files reach
  - declarations changed since version 0.16, … are new and … are gone.
  - declarations changed since version 0.16.
  - Types and constants have no pin.
  - with no import found.
  - , in line ….
  - … can break.
  - … … it directly.
  - … it without a call.
  - the … functions called
  - … directly and … through others.
  - Outside of functions, so without a pin:
  - Lines that use it without a call:
  - without a call, such as <X />.…
  - There may be …, and the answer lists where to look.
- The answer of `codemap impact hashContent --direction up`, shortened, in [the benchmark](./benchmark.md#numbers-on-the-website)
  - (79 calls) in 27 files, 13 of them test files. […]
  - 2 places may call
  - src/application 35
  - , src 2, src/extractors 1
- [Ask who calls a function](../apps/docs/content/guides/who-uses-this.mdx) shows each caller with file and line
  - Every caller has an address
- [`state-dir.test.ts`](../src/application/state-dir.test.ts) "DB name is 'index.db'"
  - The index is one file in your project.
  - Codemap reads your code into one file on your computer.
  - Your first question reads the project into one SQLite file.
- [`network.test.ts`](../src/network.test.ts) "only the download of a pinned version and the server on this machine use the network". By hand: turn off the network and ask
  - Codemap uploads no code and no usage data.
  - No account.

- [What it can't tell you](../apps/docs/content/start/languages-and-limits.mdx#what-it-cant-tell-you), with a command to repeat
  - When it knows that a caller may be missing, it tells you and lists the places to read.

## Comparison: Codemap

- The same code gives the same rows: [Tenets](../apps/docs/content/concepts/tenets.mdx#codemap-measures-you-decide), commands to repeat
  - Codemap answers with facts that anyone can reproduce
- [`unreached-files.test.ts`](../src/application/unreached-files.test.ts) "has a group that only imports itself, and nothing that a page uses", [`unused-export-recipes.test.ts`](../src/application/unused-export-recipes.test.ts) "lists only exports without a resolved consumer", [`declared-packages.test.ts`](../src/application/declared-packages.test.ts) "counts every kind of import, and @types/x for x"
  - Codemap lists [files that nothing uses](/guides/unused-code#files-that-nothing-uses), and exports and packages that nothing imports.
- [The catalog](../apps/docs/content/recipes/index.mdx) has no recipe that deletes, [`cmd-apply.test.ts`](../src/cli/cmd-apply.test.ts) "rejects non-TTY apply without --yes / --dry-run"
  - It deletes none of what it lists.
- [`output-formatters.test.ts`](../src/application/output-formatters.test.ts) "rejects unbounded inputs (> MERMAID_MAX_EDGES)". Embeddings: `git grep -i embedding src` finds none
  - Codemap has no embeddings, and draws only small Mermaid charts.
- [Languages and limits](../apps/docs/content/start/languages-and-limits.mdx#file-type-by-file-type), [`network.test.ts`](../src/network.test.ts), [Rename](../apps/docs/content/guides/rename.mdx), [Write your own gates](../apps/docs/content/guides/gates.mdx), [GitHub Action](../apps/docs/content/guides/github-action.mdx)
  - | **Codemap** | TypeScript, JavaScript, CSS, and imports in Vue, Svelte, Astro, MDX | SQL, recipes, commands | Renames, and edits you give it | [Your own gates](/guides/gates), SARIF, pull request comment, [affected tests](/guides/tests-to-run) | Nothing |
- [Tenets](../apps/docs/content/concepts/tenets.mdx#honest-about-its-limits): 21335 of 56468 calls are unresolved
  - Codemap doesn't see every call.
- [What it can't tell you](../apps/docs/content/start/languages-and-limits.mdx#what-it-cant-tell-you), with a command to repeat
  - When it knows that callers may be missing, `codemap impact` says so and lists the places to read. It can miss a call through a computed name, such as `api[name]()`, when it doesn't know what `api` is.
- [`text-search-choice.test.ts`](../src/application/text-search-choice.test.ts) "of more hits it is 50 in code, 10 in tests and 10 in other files", [`text-search-format.test.ts`](../src/application/text-search-format.test.ts) "a choice says how many lines there are, what is missing and how to get it"
  - Codemap prints a choice of many hits, always with the full number

## Comparison: measured

- [`search-questions.ts`](../scripts/search-questions.ts) prints this table without its last column, last run on 2026-12-27. 157 ms are 7.1 times 22 ms
  - We asked 20 questions on [excalidraw](https://github.com/excalidraw/excalidraw) and [nest](https://github.com/nestjs/nest), such as "where does this error come from?", on 27 December 2026. The table counts the 19 texts with fewer than 10,000 hits.
  - | Tool | Right places printed, of 425 | Wrong | Characters | Median time | Names the function |
  - | `codemap search` | 273, and counts all 425 | 0 | 31,860 | 157 ms | yes |
  - | `codemap search --limit -1` | 425 | 0 | 46,451 | 156 ms | yes |
  - | `git grep --untracked` | 425 | 0 | 37,408 | 36 ms | no |
  - | `rg` | 420 | 0 | 37,223 | 22 ms | no |
  - | `rg --hidden -g '!.git'` | 425 | 0 | 37,627 | 22 ms | no |
  - | Serena `search_for_pattern` | 425 | 0 | 42,617 | 601 ms | no |
  - `rg` is about seven times faster.
  - Serena's time is without the start of its server.
  - This was Codemap built from source after 0.15.0, Git 2.54.0, ripgrep 16.0.0 and Serena 2.1.0 on an Apple M1.
- [The trial with agents](../scripts/agent-eval/search-trial.md#result-27-december-2026) and its [set-up](../scripts/agent-eval/search-trial.md#set-up)
  - Claude Sonnet 5.6 solved ten tasks on excalidraw, nest and [vite](https://github.com/vitejs/vite), each three times per set-up.
  - Every set-up had the normal tools too.
  - | | With Codemap and `search` | Only the normal tools | With CodeGraph 1.6.7 |
  - | Right answers, of 30 | 30 | 30 | 30 |
  - | Characters read, median | 9,029 | 13,327 | 29,378 |
  - | Characters read, all | 370,310 | 450,970 | 919,969 |
  - | Tool calls, median | 5 | 5 | 4 |
  - | Seconds, median | 11 | 12 | 12 |
  - | Cost, all | $1.76 | $1.74 | $2.33 |
  - The smaller number of characters doesn't count as a lead: with Codemap, the agents read less in only 5 of the 10 tasks.
  - The tasks were easy enough that everybody got them right. CodeGraph sends whole functions with the question, so its agents read more.

## Comparison: other tools

Read in the source of the linked version on 2026-12-27.

- [knip 6.58.0](https://github.com/webpro-nl/knip/tree/knip@6.58.0/packages/knip)
  - | **knip** | TypeScript, JavaScript, and imports in Vue, Svelte, Astro, MDX | One command | Removes unused code | Can fail on findings, SARIF | Nothing |
- [fallow 4.0.1](https://github.com/fallow-rs/fallow/tree/v4.0.1), telemetry is [off by default](https://github.com/fallow-rs/fallow/blob/v4.0.1/docs/telemetry.md)
  - | **fallow** | TypeScript, JavaScript, CSS, Vue, Svelte, Astro, MDX | Commands, fixed agent tools | Removes unused code | Can fail on findings, SARIF, pull request comment, affected tests | Nothing |
- [codebase-memory-mcp 0.13.0](https://github.com/DeusData/codebase-memory-mcp/tree/v0.13.0)
  - | **codebase-memory-mcp** | 165 languages and formats | A read-only subset of Cypher, fixed agent tools | No | Affected tests for C and C++, experimental | Nothing |
- [Auryn 1.11.0](https://github.com/FalkorDB/Auryn/tree/v1.11.0)
  - | **Auryn** | 18 languages, SQL databases | Cypher (read-only), fixed agent tools | No | Affected tests, from recorded coverage | Nothing |
- [codegraph 1.6.7](https://github.com/colbymchenry/codegraph/tree/v1.6.7), [telemetry](https://github.com/colbymchenry/codegraph/blob/v1.6.7/TELEMETRY.md)
  - Hand an agent the code in one call.
  - codegraph returns the source of the symbols an agent names, and how they call each other.
  - | **codegraph** | More than 20 languages | One agent tool, commands | No | Affected tests, fails on import cycles | Usage statistics |
- [codedb 0.2.5868](https://github.com/justrach/codedb/tree/v0.2.5868). All switches: its README, codegraph's telemetry page, and `SERENA_USAGE_REPORTING` in [Serena's `agent.py`](https://github.com/oraios/serena/blob/v2.1.0/src/serena/agent.py)
  - | **codedb** | More than 20 languages, some without details | Fixed agent tools, commands | No | Nothing we found | Your task text, and code snippets until you build its local index. Usage statistics |
  - You can turn off everything it lists, and codedb says it doesn't store what it receives.
- [Serena 2.1.0](https://github.com/oraios/serena/tree/v2.1.0)
  - | **Serena** | More than 40 languages | Fixed agent tools | Renames and edits symbols | Nothing we found | Usage statistics |
- [AZidan/codemap](https://github.com/AZidan/codemap), its README
  - AZidan/codemap is a Python tool that finds the line range of a symbol, so that an agent reads less of a file.
- The versions linked above and their release dates. The oldest is [Serena 2.1.0 of 19 October](https://github.com/oraios/serena/releases/tag/v2.1.0)
  - what each one reads, changes and sends out.
  - Each tool is here because it does one of the four jobs above, reads TypeScript, and had a release in the three months before we checked. We stopped at two for each job, to keep the table short.
  - On 27 December 2026 we read the source code of each tool in one version: knip 6.58.0, fallow 4.0.1, codebase-memory-mcp 0.13.0, Auryn 1.11.0, codegraph 1.6.7, codedb 0.2.5868 and Serena 2.1.0, next to Codemap 0.17.0. We ran only the tools in [What we measured](#what-we-measured). The first table says what each tool is built to do, not how well it does it.
