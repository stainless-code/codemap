# Codemap in Rust — plan

> **Status:** started on 30 December 2026. Stages 1 to 3 are done: Rust builds a complete index alone. Decided on the same day: go on, and all effort goes here · **Effort:** XXL, in stages
>
> **Motivator:** codemap should answer for any codebase, not only for TypeScript, JavaScript and CSS. Each language adds files to parse and rows to store, and both are slow from JavaScript. So codemap becomes one Rust program before the second language comes, and every language after it is written once.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform) · **Issue:** [#822](https://github.com/stainless-code/codemap/issues/822)

---

## What we measured

A throwaway prototype against 0.17.0, on cal.com (6,115 files, 1.45 million rows), Linux arm64, 12 cores, Node 26, December 2026:

| Step                                           |                   0.17.0 |                     Prototype |
| ---------------------------------------------- | -----------------------: | ----------------------------: |
| Parse all files, or only the 5,079 TS/JS files |    709 ms, all our facts | 11 ms, only oxc's own symbols |
| Insert all rows                                |                    3.1 s |                         1.0 s |
| Build the lookup indexes                       |                    1.6 s |                         1.4 s |
| Start, open the index, one lookup              | 104 ms, checks freshness |          1 ms, checks nothing |
| Visit every node of Django (tree-sitter)       |     1,021 ms, WASM in JS |                  192 ms, in C |
| Whole full index, the right side estimated     |                    7.3 s |                    3 to 3.5 s |

What the numbers don't say:

- **The prototype extracts almost nothing.** Our extractors will add time to the 11 ms.
- **oxc's scopes don't replace ours.** oxc counts 291,769 references where the index holds 557,582, and 152,855 of ours are members such as `save` in `api.save`. The rest of the gap isn't explained yet. Our own walker ([R.11](./substrate-extraction.md#decisions)) gets ported, not dropped.
- **Lookup indexes and the commit stay as slow as they are.** On n8n they are 34 of 97 s. Only storing less helps there ([#553](https://github.com/stainless-code/codemap/issues/553)).

[#316](https://github.com/stainless-code/codemap/issues/316) asked for a Rust parser and was closed, rightly: parsing alone is 11 of 97 s on vscode. This plan is another case: everything moves, and it is the place where new languages go.

**What it won't do:** make agents answer better. The trial in [#790](https://github.com/stainless-code/codemap/issues/790) showed no gain from asking codemap more often, and speed doesn't change that. The gain is reach, time and memory.

---

## Why everything, and not only the part that builds the index

The first version of this plan moved only that part and started it from TypeScript. Two findings speak against it:

- **A rebuild is one transaction.** Other readers see the old index until the new one is complete, and an interrupted rebuild changes nothing. A second program can't write into the transaction of the first. It would have to write a file of its own, which SQLite then takes over: 1.1 million rows in 0.4 s. That works, but it is glue that gets thrown away.
- **Half a move keeps both worlds:** Node, two copies of SQLite, a start of 100 ms, a protocol between two programs, and each part ported twice at its seams.

The price: no gain reaches users before the Rust program can replace the old one, and each change to the TypeScript version has to be made twice.

---

## Decisions

| #    | Decision                                                                                                                                                                                                                                                            | Why                                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R.1  | **One program, `codemap`, in Rust.** It calls no JavaScript and is called by none. It lives in `rust/` in this repository.                                                                                                                                          | See above.                                                                                                                                                                                                                                                                                                                                                                               |
| R.2  | **Both versions meet only in files:** the index, the config, the recipes, the texts for agents. Until the switch, users get the TypeScript version.                                                                                                                 | The index is a clean cut, with a schema and a version.                                                                                                                                                                                                                                                                                                                                   |
| R.3  | **Compared from the outside.** Both versions run on the same projects, and rows, answers, exit codes and messages have to be the same. Tests that go through a command or a server run against both.                                                                | A port that is judged by its own tests repeats its own mistakes.                                                                                                                                                                                                                                                                                                                         |
| R.4  | **First the same, then better.** A bug found on the way is fixed in Rust and written down as a difference that we want.                                                                                                                                             | Otherwise nobody can tell a port error from an improvement.                                                                                                                                                                                                                                                                                                                              |
| R.5  | **One source** for the schema, the recipes and the texts. The DDL of `src/db.ts` is written to a file that the Rust program compiles in, and a test fails if they differ. `templates/` is compiled in as it is.                                                     | Two hand-written copies drift apart.                                                                                                                                                                                                                                                                                                                                                     |
| R.6  | **The same parsers in the same versions:** oxc, oxc-resolver, Lightning CSS.                                                                                                                                                                                        | Differences come from us, not from a parser.                                                                                                                                                                                                                                                                                                                                             |
| R.7  | **The config stays data.** `config.json` and the plain values in a `config.ts` or `config.js` are read from the text, as `changes` does today. If that isn't enough, Node or Bun runs the file as today, if one of them is there.                                   | Projects keep their config, and codemap needs neither.                                                                                                                                                                                                                                                                                                                                   |
| R.8  | **npm stays the main way to install:** one package per platform, and a small one that picks it.                                                                                                                                                                     | People keep their command.                                                                                                                                                                                                                                                                                                                                                               |
| R.13 | **Every platform that oxc supports.** Eight are built and tested on every change, eleven more with every release. See [Platforms](#platforms).                                                                                                                      | People take the tool that runs on their machine.                                                                                                                                                                                                                                                                                                                                         |
| R.9  | **One switch, and the TypeScript version stays as it is.** 0.18.1 is its last planned release: no features, no fixes. It is deleted one release after the Rust version became the default. A loss of data or a security problem is decided one by one.              | Work on it is lost, because it goes away.                                                                                                                                                                                                                                                                                                                                                |
| R.10 | **Languages are built in.** Nothing to install, nothing to register. This replaces the public adapter API of [#314](https://github.com/stainless-code/codemap/issues/314) and the separate package of [#315](https://github.com/stainless-code/codemap/issues/315). | One download that knows your project beats a list of packages. It stays small: the parsers of twelve languages (Python, Go, Java, C#, Ruby, PHP, Rust, C, C++, Kotlin, Swift, Scala) add 2.6 MB to the download, 31.5 MB on disk. And no foreign code runs while indexing ([Floors](../roadmap.md#floors-v1-product-shape)). What people add themselves is text, in [packs](./packs.md). |
| R.11 | **Each language has a [level](#levels-of-a-language), and the answer says which.**                                                                                                                                                                                  | Unknown stays unknown.                                                                                                                                                                                                                                                                                                                                                                   |
| R.12 | **Tables, recipes and SQL stay the contract.**                                                                                                                                                                                                                      | [Moat A](../roadmap.md#moats-load-bearing)                                                                                                                                                                                                                                                                                                                                               |
| R.14 | **A first question in a project without an index reads only the files it needs,** as today. It says that the answer comes from a part. The first question that needs the whole project builds the full index.                                                       | A full index of a large project still takes too long for one answer: 74 to 142 s for a rare name in n8n on a busy machine, against 10 to 20 s for a part of it with the TypeScript version.                                                                                                                                                                                              |
| R.15 | **`createCodemap()` goes with the switch.** `defineConfig` and the types of the settings stay in the npm package. Every `--json` answer gets published types, generated from the Rust code, with a version for the format.                                          | It only ran SQL, indexing and gates, for one project in each process, and we found no use of it outside our own repositories. A script gets the same from `--json`, in any language: 25 ms for a query from Node, 6 ms without the look for changes (685 files, busy laptop). Generated types leave the way open for clients later.                                                      |

**How it is built and written** follows [oxc](https://github.com/oxc-project/oxc), [Vite+](https://github.com/voidzero-dev/vite-plus) and [rolldown](https://github.com/rolldown/rolldown): small crates, strict lints, a pinned compiler, `just ready`. The style follows [BeautifulRust](https://github.com/morganlinton/BeautifulRust). Details: [`rust/README.md`](../../rust/README.md).

---

## Shape

A language is one module with three jobs:

```rust
trait Language {
    /// Which files are mine? Some only show it in their first line.
    fn reads(&self, path: &Path, first_line: &str) -> bool;
    /// `wanted` holds the kinds of facts that the question needs (#553).
    fn extract(&self, file: &SourceFile, wanted: Kinds, rows: &mut Rows);
    /// Where does this import lead? Level 2 and up.
    fn resolve(&self, import: &Import, project: &Project) -> Resolution;
}
```

`Rows` has room for the lines of [#671](https://github.com/stainless-code/codemap/issues/671), so each new language gets copied code too. JavaScript and TypeScript keep oxc, CSS keeps Lightning CSS. The others start with [tree-sitter](https://tree-sitter.github.io/tree-sitter/), unless a better parser exists as a Rust library.

### Levels of a language

| Level            | What works                                                                                                      | What it takes                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **1. Structure** | `show`, `search` with the function around a hit, sizes, complexity, copied code. Calls by name, marked as such. | A parser and an extractor                                                                                       |
| **2. Linked**    | `impact`, importers, cycles, unused code, `affected`, gates                                                     | The rules of the language for modules and names, and [known answers](../../scripts/known-answers/README.md)     |
| **3. Typed**     | `api.save()` leads to one method                                                                                | Facts from the compiler of the language, for example an imported [SCIP](https://github.com/scip-code/scip) file |

---

## Stages

Each one ends with a comparison against the TypeScript version ([tracer bullets](../../.agents/rules/tracer-bullets.md)).

1. **A thin line through everything:** find the files, read CSS and text files, write a new index in one transaction, answer `codemap query`. With the schema file, the comparison, and a build for each platform of [`release/contract.json`](../../release/contract.json) in CI.
2. **All raw rows:** TypeScript, JavaScript, the imports of Vue, Svelte and Astro. **Then stop or go on.**
3. **Linking:** imports and dependencies, packages, bindings, cycles, re-export chains, heritage, calls. After it a full index is the same.
4. **Updates:** one edit, 200 edits, a branch switch, worktrees, the lock, the watcher.
5. **Answers:** recipes, `show`, `search`, `explore`, `trace`, `impact`, `affected`, `changes`, gates, baselines, coverage, `apply`.
6. **Servers and agents:** MCP, HTTP, `agents install`.
7. **Python, level 1,** in a preview that people can install beside the stable version. It also tests the `Language` trait, because an interface with one user is a guess.
8. **The switch.** Then Vue, Svelte and Astro in full, Python level 2, Go, and whichever language people ask for.

### Side by side

**The first wave built the index** in four lanes, with the index as the border between them: `codemap_js` reads, `codemap_modules` and `codemap_names` link, `codemap_index` runs it all. Each lane was compared row by row with the TypeScript version.

**The second wave answers.** The border is now one function for each question: it takes the open index and what is asked, and returns the answer as data. Commands print it, servers send it. So no lane waits for another one's printing or opening.

| Lane          | Ports                                                                                                                                       | Crate                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **updates**   | an index that follows the files: one edit, many, a branch switch, worktrees, `--files`, `watch`, `unlock`, and whether an answer is current | `codemap_index`, `codemap_modules`, `codemap_names` |
| **query**     | recipes and their parameters, formats, baselines, groups, `schema`, error texts, and opening the index for all answers                      | `codemap_answers`                                   |
| **impact**    | `impact`, possible calls, `trace`, `explore`, `affected`                                                                                    | `codemap_impact`                                    |
| **search**    | `search`, `show`, `file`, `context`, `verify`                                                                                               | `codemap_search`                                    |
| **changes**   | `changes`, `gate`, the index of another commit, `pr-comment`                                                                                | `codemap_changes`                                   |
| **edits**     | `apply`, `rename`, and the checks before writing                                                                                            | `codemap_edits`                                     |
| **copies**    | copied code, coverage                                                                                                                       | `codemap_clones`, `codemap_coverage`                |
| **servers**   | MCP, HTTP, `agents install`, `skill`, `rule`                                                                                                | `codemap_serve`                                     |
| **platforms** | builds, npm packages, archives, installers, CI                                                                                              | `npm/`, `.github/workflows`                         |

Rules for a lane:

- It works on a branch of its own, `rust/<lane>`, from `feat/any-codebase`, and only in its own crates, plus one file in `apps/codemap/src` for each command. What it needs from another crate it asks for, or adds as a small commit of its own that says so.
- `rust/README.md` says how the code is written. `just ready` passes on every commit that is handed over.
- **The proof is today's tests.** `just outside <test files>` runs the tests that start codemap as a program with the Rust version. Tests that call a function inside become shared cases, or unit tests in Rust.
- A wanted difference is listed in the crate's `README.md`, with an example.
- One integrator reviews and merges. Finished pieces come early and often.
- It cleans up: `just tidy` after a hand-over, `just clean` when the lane ends, and no large projects or indexes left behind. It only deletes what it made itself.

### Platforms

| Group                                                | Platforms                                                                                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built and tested on every change, as in Vite+        | macOS arm64 and x64, Linux arm64 and x64 with glibc and with musl, Windows x64 and arm64                                                           |
| Built with every release, started once, as in oxlint | FreeBSD x64, Android arm64 and armv7, Linux armv7 with glibc and musl, riscv64 with glibc and musl, ppc64le, s390x, OpenHarmony arm64, Windows x86 |

The second group is published only while it builds and starts. A platform that breaks doesn't hold up a release.

---

## Limits, set before we start

Measured with the six repositories of [`bun run measure`](../benchmark.md#full-index-of-six-repositories) against the last release, on one machine.

**After stage 2, stop or go on.** Decided on 30 December 2026 to go on, before all limits were measured. Linking is missing then, so the seconds saved in reading, parsing and storing count, as a share of today's full index:

- [x] The six repositories give the same rows in every table that stage 2 fills, compared with `indexRows` from [`index-rows.ts`](../../src/test-helpers/index-rows.ts). In fact 17 projects do, with all tables and ids, among them n8n (17.0 million rows) and vscode (22.1 million)
- [ ] At least 25 % saved on cal.com, and 15 % on n8n and on vscode
- [ ] Its peak memory up to that point is at least 30 % lower on all three

Missed: close the plan with the numbers, delete `rust/`, and look for another way to Python.

The numbers to beat, 0.18.1 on 30 December 2026, Linux arm64, 12 cores, 16 GB, Node 26, median of 5, 3 and 3 runs:

|                                            |           cal.com |               n8n |            vscode |
| ------------------------------------------ | ----------------: | ----------------: | ----------------: |
| Whole full index                           |            10.2 s |           154.7 s |           187.9 s |
| Find and read files, write their rows      |             4.5 s |            41.1 s |            45.6 s |
| Commit                                     |             0.8 s |            22.4 s |            17.6 s |
| **To be saved after stage 2**              |         **2.5 s** |          **23 s** |          **28 s** |
| Peak memory up to there, and **the limit** | 0.91, **0.64 GB** | 1.53, **1.07 GB** | 2.48, **1.73 GB** |

**The first index needs no log.** SQLite writes each page to its log first and copies it into the index afterwards, so that others can go on reading. Before the first index there is nobody to read. Copying the finished index of vscode without its lookup indexes and then building those took 87 and 95 s with the log, and 53, 55 and 68 s without. A larger cache and more threads for sorting brought nothing. `codemap_db::create` does it that way.

That gain doesn't come from Rust. The TypeScript version could have it too, so the results are given with it and without it.

What the first complete version takes, the same machine and projects:

|                                  |            cal.com |               n8n |                  vscode |
| -------------------------------- | -----------------: | ----------------: | ----------------------: |
| First index, median              | **3.6 s**, 0.33 GB | **49 s**, 0.79 GB |       **49 s**, 1.14 GB |
| With the log, as every later one | **6.1 s**, 0.16 GB |      not measured | 106 s, 0.84 GB, one run |

Two settings of SQLite made most of the difference after reading became nearly free. With its temporary data in files, it sorts the lookup indexes in pieces and on several cores, not as one list: 8 instead of 25 s for the largest table of vscode. And a release build doesn't test the `CHECK` conditions again that the types of the rows already guarantee.

**After stage 4:**

- [ ] The same rows in every table, also after each step of [`update-equals-rebuild.test.ts`](../../src/application/update-equals-rebuild.test.ts)
- [ ] A full index takes at least 45 % less time on cal.com and 25 % less on n8n and on vscode
- [ ] No everyday job is over [its limit](../benchmark.md#limits)

**For the switch:**

- [ ] Every test that goes through a command or a server passes with the Rust version, or the difference is wanted and stands in the release notes
- [ ] The release test kit passes on all platforms

**For level 2 of each language:**

- [ ] At least 20 known answers from three projects, written down before the first run, that don't come from codemap
- [ ] Per case, no more items that are silently missing or wrong than TypeScript has in the last release
- [ ] The numbers stand on [Languages and limits](../../apps/docs/content/start/languages-and-limits.mdx)

---

## Where a port goes wrong

- **Columns.** oxc in Rust counts UTF-8 bytes, the npm package and our index count UTF-16 units. Fixtures need emoji and accents.
- **Text that JavaScript treats its own way:** `\s`, `$` and `^` in regular expressions, CRLF, the order of `sort()`, and invalid UTF-8, which becomes U+FFFD before we hash it.
- **Hostile files.** Very deep nesting overflows a native stack and ends the process, and no `catch` helps. The program needs large stacks, a time limit per file, and a way to go on after a crash of a parser: today stylesheets have a process of their own for that ([#504](https://github.com/stainless-code/codemap/issues/504)).
- **Files with syntax errors** keep the rows they have today.
- **Apple Silicon.** Linux builds that archive today because nothing is compiled ([packaging](../packaging.md#releases)). That ends with the preview.
- **`npm install --omit=optional`** leaves the program out. The message has to say so, and how to fix it.
- **Names of folders.** Windows has several for one (`RUNNER~1`, `c:\` and `C:\`), and on macOS `/var` leads to `/private/var`. Compare folders by the file they are, not by text.
- **Files in use on Windows.** A file that somebody reads can't be replaced, and the files of a program stay locked for a moment after it ends. A command line holds 32,767 characters, so long lists go to Git through stdin.
- **Watchers lose events.** On macOS they come late under load, on Linux files are missed right after a new folder, on Windows an event without a name means that some were lost. A question right after an edit can't trust the watcher alone.
- **An old server beside a new version** must not write into the new index. And a first run after an upgrade that is stopped halfway must leave something that works.
- **Words from config files** that aren't names of packages, such as passwords, never go into the index, not even into the free pages of the file.
- **Input that comes late or never:** `pr-comment -` waits for it, and a named pipe in the project must not block the reading.
- **Publishing.** The packages of the platforms go first, the main one last. npm lists a version minutes before its file can be loaded. Programs for macOS need at least an ad-hoc signature. The names of the archives and installers stay, because existing installs use them.

The release kit asks the finished program, not the code: about 1,580 checks of commands and servers, upgrades, random edits, kills, and answers compared with the TypeScript compiler. It has to pass before the switch.

---

- **Other sessions on `main`.** The TypeScript version goes on while this is built. The comparison always runs against the current `main`, not against the state on the first day.

---

## Not here

- **Embeddings, and a model in the box** ([Floors](../roadmap.md#floors-v1-product-shape)).
- **A number instead of the path in each row.** Views made joins slow, see [#767](https://github.com/stainless-code/codemap/issues/767).
- **References computed on demand instead of stored.** Parsing is now fast enough to try it, and references with their bindings are two thirds of all rows. It may fail for the same reason as #767, so it gets a probe with the limits from there, after the switch.
- **Types from the TypeScript compiler.** That needs no Rust and gets its own probe.
