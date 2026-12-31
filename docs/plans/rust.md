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

| #    | Decision                                                                                                                                                                                                                                                                                                   | Why                                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R.1  | **One program, `codemap`, in Rust.** It calls no JavaScript and is called by none. It lives in `rust/` in this repository.                                                                                                                                                                                 | See above.                                                                                                                                                                                                                                                                                                                                                                               |
| R.2  | **Both versions meet only in files:** the index, the config, the recipes, the texts for agents. Until the switch, users get the TypeScript version.                                                                                                                                                        | The index is a clean cut, with a schema and a version.                                                                                                                                                                                                                                                                                                                                   |
| R.3  | **Compared from the outside.** Both versions run on the same projects, and rows, answers, exit codes and messages have to be the same. Tests that go through a command or a server run against both.                                                                                                       | A port that is judged by its own tests repeats its own mistakes.                                                                                                                                                                                                                                                                                                                         |
| R.4  | **First the same, then better.** A bug found on the way is fixed in Rust and written down as a difference that we want.                                                                                                                                                                                    | Otherwise nobody can tell a port error from an improvement.                                                                                                                                                                                                                                                                                                                              |
| R.5  | **One source** for the schema, the recipes and the texts. The DDL of `src/db.ts` is written to a file that the Rust program compiles in, and a test fails if they differ. `templates/` is compiled in as it is.                                                                                            | Two hand-written copies drift apart.                                                                                                                                                                                                                                                                                                                                                     |
| R.6  | **The same parsers in the same versions:** oxc, oxc-resolver, Lightning CSS.                                                                                                                                                                                                                               | Differences come from us, not from a parser.                                                                                                                                                                                                                                                                                                                                             |
| R.7  | **The config stays data.** `config.json` and the plain values in a `config.ts` or `config.js` are read from the text, as `changes` does today. If that isn't enough, Node or Bun runs the file as today, if one of them is there.                                                                          | Projects keep their config, and codemap needs neither.                                                                                                                                                                                                                                                                                                                                   |
| R.8  | **npm stays the main way to install:** one package per platform, and a small one that picks it.                                                                                                                                                                                                            | People keep their command.                                                                                                                                                                                                                                                                                                                                                               |
| R.13 | **Every platform that oxc supports.** Eight are built and tested on every change, eleven more with every release. See [Platforms](#platforms).                                                                                                                                                             | People take the tool that runs on their machine.                                                                                                                                                                                                                                                                                                                                         |
| R.9  | **One switch, and the TypeScript version stays as it is.** 0.18.1 is its last planned release: no features, no fixes. It is deleted one release after the Rust version became the default. A loss of data or a security problem is decided one by one.                                                     | Work on it is lost, because it goes away.                                                                                                                                                                                                                                                                                                                                                |
| R.10 | **Languages are built in.** Nothing to install, nothing to register. This replaces the public adapter API of [#314](https://github.com/stainless-code/codemap/issues/314) and the separate package of [#315](https://github.com/stainless-code/codemap/issues/315).                                        | One download that knows your project beats a list of packages. It stays small: the parsers of twelve languages (Python, Go, Java, C#, Ruby, PHP, Rust, C, C++, Kotlin, Swift, Scala) add 2.6 MB to the download, 31.5 MB on disk. And no foreign code runs while indexing ([Floors](../roadmap.md#floors-v1-product-shape)). What people add themselves is text, in [packs](./packs.md). |
| R.11 | **Each language has a [level](#levels-of-a-language), and the answer says which.**                                                                                                                                                                                                                         | Unknown stays unknown.                                                                                                                                                                                                                                                                                                                                                                   |
| R.12 | **Tables, recipes and SQL stay the contract.**                                                                                                                                                                                                                                                             | [Moat A](../roadmap.md#moats-load-bearing)                                                                                                                                                                                                                                                                                                                                               |
| R.14 | **A first question in a project without an index reads only the files it needs,** as today. It says that the answer comes from a part. The first question that needs the whole project builds the full index.                                                                                              | A full index of a large project still takes too long for one answer: 74 to 142 s for a rare name in n8n on a busy machine, against 10 to 20 s for a part of it with the TypeScript version.                                                                                                                                                                                              |
| R.15 | **`createCodemap()` goes with the switch.** `defineConfig` and the types of the settings stay in the npm package. Every `--json` answer gets published types, generated from the Rust code, with a version for the format.                                                                                 | It only ran SQL, indexing and gates, for one project in each process, and we found no use of it outside our own repositories. A script gets the same from `--json`, in any language: 25 ms for a query from Node, 6 ms without the look for changes (685 files, busy laptop). Generated types leave the way open for clients later.                                                      |
| R.16 | **The index stays `.codemap/index.db`,** and nothing is built so that an older version can run beside this one. The changelog says to stop servers of older versions before the upgrade.                                                                                                                   | Before version 1, breaking changes are allowed, and good names are worth more than sparing people who skip the changelog. A server of 0.18.1 doesn't notice that a newer version wrote the index.                                                                                                                                                                                        |
| R.17 | **We learn from other tools first,** for each language, each large feature and what exists already. Their public bug reports are run against codemap, and what fails becomes a test and a fix. Ideas and facts only, never code, and no sentence about them on public pages without proof.                 | Others have paid for these lessons. A run shows more than a list of features.                                                                                                                                                                                                                                                                                                            |
| R.18 | **A path shortcut in `vite.config` counts, if it is written as a plain value.** `resolve.alias` is read from the text, the file is never run, and only where no tsconfig leads the name somewhere. Anything else stays open and is named. Other tools (webpack, Babel, Jest) need a decision of their own. | It says where an import leads, as a tsconfig does. That codemap reads no settings of frameworks was about files that they load. In one project without a tsconfig, 269 of 835 imports lead nowhere because of it. Decided on 31 December 2026.                                                                                                                                           |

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

**Measured on 31 December 2026,** with tree-sitter 0.27.3, so that nobody has to do it again:

- **What a grammar adds to the program** (in brackets packed): Java 0.5 MB (0.1), C 0.7 (0.1), PHP 0.9 (0.1), Ruby 2.2 (0.2), C++ 3.5 (0.3), Kotlin 3.6 (0.4), C# 5.7 (0.4), Swift 17.7 (1.2). Those without Swift: 16.1 MB (1.5).
- **They build for 18 of our 19 targets.** OpenHarmony wasn't tried, because the SDK was missing. The start stays below 10 ms with all of them.
- **Files with a part that the grammar can't read:** below 1 % in Java, C# and Ruby, 3 % in Kotlin, and nearly half in C and C++, because of macros.
- **Pure Rust instead:** only PHP has a parser that is kept up, `mago-syntax`. It is many times faster, but brings about 50 crates, among them `blake3` with C and assembler, and a second `notify`. For Java, C#, Kotlin, Swift, C++ there is none.
- **The queries of the grammars (`tags.scm`) are too coarse:** that of Java has no enum, record, constructor or field. So each language has [a table of its own](../../rust/crates/codemap_structure/README.md).

### Levels of a language

| Level            | What works                                                                                                      | What it takes                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **1. Structure** | `show`, `search` with the function around a hit, sizes, complexity, copied code. Calls by name, marked as such. | A parser and an extractor                                                                                       |
| **2. Linked**    | `impact`, importers, cycles, unused code, `affected`, gates                                                     | The rules of the language for modules and names, and [known answers](../../scripts/known-answers/README.md)     |
| **3. Typed**     | `api.save()` leads to one method                                                                                | Facts from the compiler of the language, for example an imported [SCIP](https://github.com/scip-code/scip) file |

### When a language is done

Quality comes before the number of languages. Each one stays behind its setting, and no public page names it, until all of this is true. The numbers stand in the README of its crate, with the date and the projects.

1. **No wrong answer is stated as certain.** What codemap can't know is `possibly`, `unknown` or `null`, with the reason. A call that only has the right name never becomes a link.
2. **Known answers by another judge** (the compiler, the language's own tools, reading) were there before the code, from real projects of different kinds, and all of them hold.
3. **An outside check** by somebody who didn't build it, in projects that no rule was made for: at least 98 % right for `impact`, `affected` misses no test without saying so, and at least 95 % right for lists of unused code. For those lists, also how much they miss: an empty list is always right.
4. **An update gives what a new index gives,** in random edits with this language, also with a server and with commands in a row.
5. **What people do most, works first.** Cases are sorted by how often they occur in real projects. A curiosity gets "not sure" and a line in the README, not a rule.
6. **It costs nothing where it isn't used,** and in its own projects the time and memory are measured.
7. **Each answer says the level** if it is below 2, so nobody takes a list by name for a list of callers.

One language at a time in each lane: the next one starts when the last one is done, or when we decide to leave it at its level.

### What a second linked language needed

Python is the first language beside JavaScript whose imports and names are followed. This is what the code knew only for JavaScript, and what Go and Rust will find. What Python answers now is in [its README](../../rust/crates/codemap_python/README.md#what-works).

**What fitted as it was:** the tables, most recipes, `impact`, `trace`, the walk of `affected`, cycles, gates, and the whole of an update. A language that fills `imports`, `exports`, `references`, `scopes`, `type_heritage` and `calls` gets them for nothing.

| Where                 | Made for JavaScript only                                                                                       | What it is now                                                                                                                                                                                                                                               | For Go and Rust                                                                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `languages.rs`        | `extract` sees one file and nothing else                                                                       | `SourceFile` has the modules of the project, because in `from a import b` only the project says whether `b` is a file. **It is a field for Python, not a part of the trait**                                                                                 | Go needs the package of a folder, Rust the tree of `mod`. With the third language, the field should become `project: &dyn Project`                                                   |
| `codemap_modules`     | One resolver, oxc's                                                                                            | `Resolver` asks one interface, `LanguageModules` in `language.rs`, with Python behind it: `find`, `could_be_in`, `folders_of`, `learn`, `write_edges`. `Language` has what is known before a project is read: file names, manifests, and what counts in them | One implementation each. Go: `go.mod` and `go.work`, names decide which file of a package is meant, and the files of a package have edges of their own. Rust: `Cargo.toml` and `mod` |
| `resolution_coverage` | One number for the project                                                                                     | One for each language, or a good one hides a bad one                                                                                                                                                                                                         | Nothing to do                                                                                                                                                                        |
| `codemap_names`       | An import binds a name in the whole file, a name of a module has one meaning, a class member is found by types | `index/python.rs`: imports in functions, `*`, packages that have their modules as names, `try` and `except`. `calls/python.rs`: `self`, `super()`, paths with dots. Bindings and heritage ask the language of the file first                                 | Go: all files of a folder share their names, and a method belongs to its receiver. Rust: `use` in any block, `impl` apart from the type, traits. Macros stay open                    |
| `exports`             | Written by somebody                                                                                            | A module of Python offers everything, so `kind` has `internal`: there, but not meant for others. Recipes that list exports leave it out                                                                                                                      | Go: capital letters. Rust: `pub(crate)` is something between the two                                                                                                                 |
| `imports`             | One row for each statement                                                                                     | One for each file that it loads, and the `kind` `lazy` for one in a function                                                                                                                                                                                 | One row for each path in `use a::{b, c}`                                                                                                                                             |
| `calls`               | Somebody has written each call                                                                                 | `provenance` has `fixture`: the test tool makes the call. Recipes that ask for calls in the code compare with `ast`                                                                                                                                          | `init()` of Go, `main`, tests: who calls them stands nowhere either                                                                                                                  |
| Unused things         | A file is reached or not, an export is imported or not                                                         | Three columns for all languages: `used`, `why`, `seen_at`. What nobody can know is left out, and counted. The rules for Python are one SQL file, `uncertain.sql`                                                                                             | Its own rules in the same table: `//go:linkname`, build tags, `#[no_mangle]`, derive macros, features                                                                                |
| `affected`            | Only imports load a file                                                                                       | `loaded.rs`: Python runs `__init__.py`, pytest `conftest.py`, without an import                                                                                                                                                                              | Go: a test belongs to its folder. Rust: a test belongs to its crate, so most changes reach all of them                                                                               |
| Lists of files        | One view, `structure_only_files`: nobody follows their imports, so nothing is said about them                  | A second view, `other_language_files`: their imports are followed, but questions about npm, JSX or editing aren't for them                                                                                                                                   | Take the language out of `structure_only_files`, and the answers stop saying that they don't know                                                                                    |

**What Go added** (level 2, 31 December 2026; how it was compared stands in [its README](../../rust/crates/codemap_go/README.md#links-compared-with-the-type-checker)): `dependencies.kind` has `package`, because the files of a Go package use each other without an import. `references.receiver_type` finds a method that is handed on as a value. `type_heritage` has rows that nobody wrote: codemap compares the methods of each type with those of each interface. A test concerns all files of its package. Types stand in the tables as Go writes them.

**What Rust added** (level 2, 31 December 2026; how it was compared stands in [the README of its paths](../../rust/crates/codemap_crates/README.md#checks)): `dependencies` comes from the names that a file uses, not from its imports, because everybody takes everything from `lib.rs`. `package` also stands for a type and an `impl` of it in another file. `imports.kind` has `mod`. A test stands in the file that it tests. The types are in the columns and the format that all languages share, with `param` for a type that only the object knows. The walk over them is its own, as in Go: only `codemap_crates` knows `impl` blocks and `pub use`.

**What it cost.** About 6,200 lines, tests included. The part that took longest was what a list may claim, not how the language works. The order that worked: known answers by other judges first, then a thin line through everything, then random edits compared with a new index. Comparing whole projects with another judge at the end still found five mistakes that no known answer had shown, so it belongs to each language.

**The next one should start by** making `SourceFile` and `Resolver` ask one interface for the modules of a language, with JavaScript, Python and the new one behind it. With two languages that interface would have been a guess.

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
8. **[The switch](#the-switch).**

After it, one language at a time, each finished to level 2 before the next: **Python** (started beside the switch, on its own branch), then **Go and Rust** side by side, then Vue, Svelte and Astro in full, then whichever people ask for. Go has few and strict rules for imports. Rust we need ourselves: without `src/`, codemap couldn't answer about its own code.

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

**For the switch:** see [What must be true before step 6](#what-must-be-true-before-step-6).

**For level 2 of each language:**

- [ ] The reported mistakes of other tools are our tests: at most 40 cases from public issues, collected before the code, each with an example in our own words and the right answer. They stand in `rust/tasks/lessons.md`
- [ ] At least 20 known answers from three projects, written down before the first run, that don't come from codemap
- [ ] Per case, no more items that are silently missing or wrong than TypeScript has in the last release
- [ ] The numbers stand on [Languages and limits](../../apps/docs/content/start/languages-and-limits.mdx)

---

## The switch

Stage 8. The Rust program takes the place of the TypeScript version under the same name. `src/` stays in the repository for one more release ([R.9](#decisions)), so the switch and the deletion are two separate steps.

### What breaks

Codemap isn't version 1 yet, so nothing is built to let old and new work side by side. These lines go into the changelog:

- **Stop servers of older versions before you upgrade** (editors, `codemap mcp`, `codemap serve`, `codemap watch`). They write to the same index. Checked with 0.18.1 and an index with a higher number: `mcp` and `watch` put their own in its place after the next edit, `serve` at the next question.
- **Change `.codemap/version` if your project has one.** As long as it names an older version, codemap starts that one. And 0.18.1 can't start a version in Rust: install the new one first.
- **`createCodemap()` is gone.** Start `codemap` with `--json` instead.
- **The first question builds the index anew.** Saved baselines and coverage stay.
- **`in_file` and `--in-file` mean one file or one folder.** Before, they were the start of a path: `src` also changed `src2`, `_` matched any character, and `src/multi` found `src/multi.ts`. Write the whole file name now.
- **`path_prefix` in `churn-complexity` and `duplicates` is taken letter by letter.** `_` and `%` no longer stand for anything else.
- **`sarif`, `annotations` and `codeclimate` name files from the top of the repository.** Before, a project in `packages/a` got `src/x.ts`, which GitHub and GitLab don't find. Whoever added the folder in a script takes that out. The JSON and the table still count from the project.
- **Lists of unused code only have what nothing uses.** `unimported-exports`, `exported-functions-without-callers` and `unreached-files` say so in `used`, `why` and `seen_at`, and count what they left out. `include_uncertain=1` lists that too: exports of a package without `"private": true`, of entry files, of files that nobody imports, and of modules that the code hands on whole. The columns `used_in_file`, `is_entry_file`, `entry_rule`, `reason` and `evidence_json` are gone, and `file_mentions` has a new one, `is_string`.
- **`exported-functions-without-callers` lists more:** a call of another function with the same name no longer hides one.
- **A gate fails when what it looks at isn't there:** a path in its `params` that leads nowhere, or `rule-violations` when the pattern of every rule matches no file. Before, it passed without a word. The message names the folder that was probably meant.
- **Node isn't needed any more,** except to install with npm and for a `config.ts` with code in it.

Whoever goes back to 0.18.1 gets a new index at the first command, and keeps the saved baselines.

### What answers better

The same files give other rows than with 0.18.1. The README of each crate has the examples, under "Different on purpose". These lines go into the changelog too:

**Names and calls.** In six real projects, 4,415 uses lead to another declaration than before, and TypeScript's own checker finds the same one.

- **A name in a block leads to its own declaration.** With `const save` in an `if` and a function `save` outside, all uses in the function went to one of the two. Braces, a `switch` and `for (let …;;)` are now a `block` in `scopes`, and a `var` belongs to its function.
- **`const prisma` comes before `declare global { var prisma }`.** All uses of the first went to the second, also those in other files, and calls on it had no target. What stands in `declare global` now says so: `global var prisma`.
- **The variable of `for (const item of items)` is one symbol,** not two, so its uses are certain.
- **`import name = require("…")` is an import.** `import console = require("./a")` counted as the global `console`.
- **What hides `import * as api` isn't the module.** With a parameter `api: Shop`, `api.load()` leads to the method of `Shop`.
- **A variable may be called `promise`:** `(await promise).open()` leads to the method.
- **A default class without a name has members,** and calls in it have a caller.
- **`as const` is no longer a use of a name `const`.**
- **`unused-imports` leaves `import "./init"` where the module does something when it's loaded.** Before, `apply` took the whole statement away, and the program with it.
- **Four recipes have other columns.** `find-await-in-loop` names the `function` around the `await` instead of `caller_scope`, which was often `$anon_7`. `find-swallowed-errors` has `line_start` and `line_end`, so SARIF and annotations point to the place. `find-barrel-files` and `files-largest` say `file_path` like the others, and the first counts `re_exports`. Columns that were the same in every row are gone: `in_loop`, `is_barrel`, `catch_rethrows`.
- **An empty answer tells a wrong name from a right one.** `call-path`, `type-ancestors`, `type-descendants` and `migrate-deprecated` say when nothing in the index has the name, as others do for a path, and a gate with it can't run. `call-path` also says when both names are right and no way leads there.
- **`type-ancestors` ends with the base from outside the project,** such as `React.Component`, with no file. The answer was empty for a class that only extends a library.
- **Fewer wrong rows in the lists of unused code.** An outside check read 66 rows in five projects. What it found is right now: the source of an entry in `dist/production/`, a name in a list of strings or made by a template, a file that code loads by its path, and what a page in Markdown tells its readers to import. Also a file that code beside it names, as in `join(__dirname, "lib", "helpers.js")`, and the entries of a package with `"private": true` and a `publishConfig`: that one publishes the folder of its build.
- **`unimported-exports` tells an export that its own file uses from one that nothing uses.** `used` is `in_own_file` for the first, and `no` only for the second, so a program that asks for `used = 'no'` now gets what can go completely. The first line of the answer counts both, and each row has a `line_start`.
- **`circular-imports` has the line of the import** with which the way around begins, so SARIF, annotations and editors lead there.
- **`env-var-audit` works for Vite, Bun and Deno.** It finds `import.meta.env.X`, `Bun.env.X`, `Deno.env.get("X")`, `const { X } = process.env`, and `env.X` after `const env = loadEnv(…)`, also in Vue, Svelte and Astro scripts. New columns: `read_from`, `first_use` and `declared_at`, the `.env` file or the type that names the variable. In excalidraw it lists 35 variables instead of 13. The index has the new kind `import-meta-env` in `runtime_markers`, so it is built again once.
- **Every recipe takes `row_limit`.** 29 refused it. They still show all rows without it. `codemap apply` refuses it for edits, because half of a change can break the code.
- **`type-ancestors` says in `extended_in` which type names the base,** as `file:line`.
- **The first line of each recipe says in plain words what it lists,** because `codemap recipes` and agents choose by it. 29 of them read like "Parse-resolved call sites with precise positions".
- **The line is `line_start` in every recipe.** `find-import-sites` and `find-decorator-usage` called it `line`, `rule-violations` had both.
- **Types in JSDoc of JavaScript are uses:** `@type {import("./types").Doc}` and `@import { Doc } from "./types"`. Such a type was listed as unused.
- **`declare module "x"` says what a module has.** An import from `"x"` leads to the declaration in it, if a package around the file has one, the nearest first. In `declare module "./events"`, a type of that module needs no import, so it's no longer listed as unused. Behind `export = name`, the members of the namespace `name` are found too, and `rename` refuses such a name if another file imports it: it used to change only the declaration.

**Symbols and types**

- **Types are complete** in `signature`, `return_type`, `type_members` and `type_heritage`: object types, tuples, literals and function types were missing or cut.
- **A rest parameter has its type,** as in `...ids: string[]`.
- **`get<T>(): T` has its type parameter,** also without parameters.
- **`extends React.Component<Props>` has its type arguments.**
- **A parameter with a decorator and a `?` stands at its name.** `rename` refused it before.
- **Each component of a statement has its own hooks,** and `0` can be the name of a member.

**`impact`**

- **A list of callers is only called complete if nobody else can hold the function.** "codemap knows of no place that may call it" was wrong for a function in `register({ … })`, `export default { … }` or `self.onmessage = …`, for a part of an object that is handed on, for `const { save } = await import(path)` and for `x[Keys.Run]()` on an unknown object. The answer now names the line. Uses of the name on unknown objects have their lines too.

**Recipes**

- **`unreached-files` leaves out `.ts` files that only declare something for everybody:** `declare global`, `declare module "x"`, `declare const`, or types without an `import` or `export`. The signature of such a variable, class or enum now begins with `declare`.
- **A type in `import()` counts as an import.** `typeof import("./page")` in TypeScript and `@type {import("./types").Doc}` in JavaScript lead to a file as `import type` does, in `impact`, `affected`, `fan-in`, `unreached-files` and `dependencies`. `impact page.ts` used to say that no file imports it.
- **`circular-imports` with `include_type_only` knows `import("./b").B`,** as it knows `import type`.
- **`duplicates` tells apart what does something else.** `{ x: 1 }` and `{ x: save(all) }` were the same, and so were `a && b` and `a || b`. In cal.com, it lists 1,421 places instead of 2,105. Names and plain values still don't count.
- **`css_variables.value` is what is written.** `45deg`, `calc(…)` and `url(…)` were empty, `oklch(…)` was JSON, and `rgb(0 0 0 / 0.1)` lost its transparency.
- **`css_variables` has variables only.** `content`, `pointer-events` and others were in it too, in cal.com 153 of 1,381 rows.
- **`unread-enum-members` and `files-by-untested-churn` are new:** enum members that nothing reads, and files that change often with few of their lines run by tests.
- **`impact State.Gone` names the lines that read a member of an enum,** or says that none does.
- **`package-mismatches` reads workflows with Windows line ends.**
- **`impact` on a constant, a type or an enum names imports that lead nowhere or stand in a file whose code isn't read,** such as `.vue`. It used to say that it knows of no use.
- **`impact` names what still imports or passes on something that nobody uses,** because those lines break when it's deleted: `2 lines in 2 files still import it or pass it on, and break without it, first src/b.ts:1.`
- **`affected` takes `a.test.mjs` for a test,** and `.cjs`, `.mts` and `.cts`, also when it has no `describe`, `it` or `test`. It used to say that no test file imports the change.
- **A project of Deno has its packages.** `deno.json` and `deno.jsonc` say where imports lead: `workspace`, `links`, `exports`, `imports`, `scopes` and `importMap`. In denoland/std, no import of another package led anywhere. `Deno.test` is a test, and `a_test.ts` the name of one. `changes` and `affected` compare the packages in `imports` like those of a `package.json`.
- **`affected` says when an import through an alias leads nowhere and may mean a file of the change,** as in a fresh checkout of a SvelteKit or Nuxt project. It used to say that no test file imports it. `changes` names such imports as possible uses, where it said "no use outside of tests found".
- **`codemap file` for a path that isn't in the index names the path and what may be meant,** and no longer an address such as `codemap://files/src%2Fa.ts`.

**Tests to run**

- **`affected` lists tests that need a changed file without importing it:** through a setup file or the config of Vitest, Jest or Mocha, a worker, a child process, a mock in `__mocks__`, or another condition of a `package.json`. It was "No test file imports …". Checked against what Vitest really loads: of 1,697 files in nest, xstate and hono, none gets an incomplete list that says it is complete. What a file loads this way is in the new table `file_loads`.
- **`a.test.mjs`, `.mts`, `.cjs` and `.cts` count as tests** without `test_glob_only`, and so does a file that takes `test` from `node:test` under any name.

**Updates of packages**

- **`changes` compares Python:** functions, classes, methods and constants that were added, changed, moved or removed, who still uses them, and what lost its last use. It used to say "0 compared". Over 80 commits of marshmallow and starlette it finds 146 of the 152 declarations that Python's own `ast` says are different, and no other. A function that is gone although its own file still calls it has a line of its own, because nothing else says so before the line runs. A comment or a docstring alone is no change.
- **`changes` compares Go:** functions, methods with their type, types, constants and variables that were added, changed, moved or removed, who still uses them, and what its package or another one no longer uses. It used to say that the `.go` file wasn't compared. Over 30 commits of bbolt and afero it finds all 187 declarations outside of tests that `go/ast` says are different, and one more that was only wrapped differently. A move to another file of the package breaks nobody, and spacing or a comment is no change. If another file of the package still has the function, as for another system, or an interface of the project asks for the removed method, a line says so. An exported method that nobody uses any more isn't named, because an interface of another module may ask for it.
- **`impact <file>` and `importers-of-file` say when an import that leads nowhere may mean the file,** as with an alias that stands only in `webpack.config.js`. It used to say "codemap knows of no place that may import it".
- **`affected` says when it can't know who uses a changed file:** one in Go, Java or SQL, a `Dockerfile`, a README, or Python without the setting. It used to say "No test file imports `store/store.go`", which looked like an answer. `terminated_by` is `unfollowed` then, and `unfollowed_files` names them. A file that isn't code counts as known when an import leads to it. A folder stands for its files: `affected packages/core/injector` said the same in nest, where 558 test files need it.
- **`affected` for Python follows names in texts:** `patch("app.svc.send")`, `"app.queue:Queue"`, and what the settings of Django, Celery or Scrapy name. Compared with the coverage of each test, celery missed 304 of 2,696 pairs of source file and test file, and misses none now. poetry misses 3 of 3,896 without a word, before 122. In flask and httpie nothing was missing. The price: celery names 37 % more pairs, saleor 14 %.
- **`affected` leaves out tests that need a change only for its types,** and says how many: "12 more test files need the change only for its types". `import type` is gone when a test runs. In samples that takes off 21 % of the tests in nest and 60 % in n8n. Compared with the files that Vitest loads in nest, xstate and hono, no test is missing because of it.
- **`affected` on a changed lock file lists the tests that import one of its packages (#839),** also through a package that needs it: "`eventsource` 5.1.7 → 5.1.9. 5 test files import it". It was "No test file imports `package-lock.json`". It reads the lock files of npm, pnpm, Yarn and Bun. `affected --package react` asks before the update.

- **`impact zod` lists which files import a package and which functions, classes, types and constants use it.** It was "No indexed file defines "zod"". `npm:zod` asks for the package when something else has the name.

- **`changes` lists the packages that a changed lock file brings in another version (#839),** and how many files import them. It only said that one `.json` file wasn't compared.

**Projects and files**

- **Files that `import.meta.glob("./pages/*.ts")` or `require.context(…)` loads count as imported** in `affected`, `impact` on a file and `changes`: a changed page now chooses its tests. In `dynamic_imports`, these calls are rows with the `source_kind` `pattern`.
- **A `package.json` may begin with a byte order mark,** and `pnpm-workspace.yaml` may say `packages: ["packages/*"]`. The packages of such a project weren't found.
- **`$$` in an import of an own package means `$$`.**
- **Imports in the markup of a Svelte file count,** as in `{#await import("./Map.svelte")}`. `affected` missed the tests behind them without saying so.
- **An empty frontmatter in MDX, and in Vue and Svelte an empty `<script />` or a `<Foo.Bar>`,** no longer hide or move the imports behind them.
- **A Vue, Svelte or Astro page may have thousands of unclosed tags.** One of 700 KB took a minute or hit the time limit, and takes 10 ms now.

**New**

- **codemap reads Python.** `impact`, `affected`, `changes`, `move`, `rename` for all but methods, import cycles, and the lists of unused code, without a setting. An outside check in five projects that no rule was made for deleted 100 functions, methods and properties and asked for the callers of 100: wherever codemap said that nobody uses something, or that no caller is missing, that was right. `apply` doesn't edit Python. **A gate can turn red without a change of the code,** because more code is read: save the baseline again, or set `"python": false`.
- **codemap reads Go.** `impact`, `affected`, who implements an interface, and functions that nobody calls, without a setting. In checks against Go's own type checker, 99.7 % of the calls in projects that no rule was made for lead to the right function, and none to a wrong one. It doesn't work out build tags, and answers with such files say so. **A gate can turn red without a change of the code,** because more code is read: save the baseline again, or set `"go": false`.
- **Vue files are read with their templates.** `impact format` names `{{ format(total) }}` with the component as its caller, `impact Cart` names each `<Cart />` and `<cart />`, and `codemap rename` changes them there. Only their imports were known, and every answer said that calls in them may be missing. In koel, codemap has 2,050 uses of 300 exported names in components, and the language server of Vue has all of them. It has 12 more, which stand left of an `as` in an import or are taken out of `await import(…)`.
- **`impact Shop.total` lists the tags that set a prop** of `Shop.vue`, as `:total="…"`, `total="…"` or `v-model:total`. It says how many tags may set it through `v-bind="rest"`.
- **`@/cart` leads somewhere if only `vite.config.*` says where,** as in many projects without TypeScript. It takes places that are written down, such as `path.resolve(__dirname, "src")`, and doesn't run the file. A tsconfig comes first. Such an import led nowhere, so the uses behind it were missing.
- **What Nuxt gives to every file by its name counts as imported:** `useCart()` out of `composables/`, `money()` out of `utils/`, `<CommonTagList>` for `components/common/TagList.vue`, and what the server gets out of `server/utils/`. `affected` and `impact` name these uses. It takes Nuxt's folders for granted, so for a folder that only the config names, they say that uses may be missing.
- **`codemap move <path> <new path>`** gives a file or a folder a new place and corrects the imports, in the style of each file. It names every place that it can't correct, also in texts that call the file by an import name. In a project with Python it corrects those imports too. Also a tool of the servers.
- **`codemap move <file>#<name> <other file>`** takes one declaration to another file, with its comments and imports. Everybody who imports it follows. It refuses if the code would mean something else there, or if a value would be missing while the files load. `--keep-export` keeps the name in the old file.
- **`codemap rename` takes `#names` and `private` members** of a class, because only the class can use them. All other members are still refused. `'#size'` and `size` both find `#size`, also in `show` and `impact`.
- **`codemap apply remove-export-keyword`** takes the word `export` away from what nobody imports, and says for each export that it leaves alone why.
- **`codemap apply migrate-deprecated` takes a replacement from another module.** With `replacement_from`, each file gets the import that it needs, and loses the old one.
- **`./View.jsx` leads to `View.tsx`,** as in TypeScript.

### What depends on the TypeScript version

**What people use**

| What                                                 | At the switch                                                                                                             | Before it, and by whom                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| npm package `@stainless-code/codemap`, `bin`         | Moves: a launcher and one package per platform instead of `dist/`                                                         | Done. npm, pnpm, yarn and Bun install it on Linux, macOS and Windows, also over 0.18.1 and back                          |
| `createCodemap()`, `main`                            | Goes ([R.15](#decisions)). An import of it fails                                                                          | Done on `rust/switch-docs`: the changelog, and a page with `--json`                                                      |
| `defineConfig` and the types of the settings         | Stays, with the types made from the Rust code                                                                             | Done                                                                                                                     |
| Types of the `--json` answers                        | New: `Answers["impact"]`                                                                                                  | Done                                                                                                                     |
| Archives and `checksums.txt`                         | Stays: the same names and members, without Node                                                                           | Done                                                                                                                     |
| `install.sh`, `install.ps1`                          | Stays. The refusal of musl goes                                                                                           | Done. Tried with the real archives. The refusal of musl is gone on `rust/switch-docs`, tried on Alpine                   |
| Homebrew                                             | Is rewritten: the archive instead of the npm package, no Node                                                             | The formula: done. Done on `rust/switch-docs`: the release pushes it to the tap                                          |
| GitHub Action                                        | Stays: it goes through npm. It needs Node only for its own scripts                                                        | Done. Tried with the new packages                                                                                        |
| `.codemap/version`                                   | Stays                                                                                                                     | servers: finished (`codemap_pin`)                                                                                        |
| The index of a project                               | Stays at `.codemap/index.db`. Its schema gets a higher number, so it is built anew once. Baselines and coverage stay      | Done: 56, and 0.18.1 has 54                                                                                              |
| Agents that were set up earlier                      | Stay: the entry runs `codemap mcp`, often with `@latest`. Those get the new version at the next start, without a question | Done: the entries that 0.18.1 writes for Claude Code, Cursor, Copilot and Gemini start the new version and get an answer |
| `config.ts` with code in it, and gates with `--base` | Stay. Node or Bun runs them, if one is there                                                                              | A message for people who installed without npm and have neither                                                          |

**What builds and publishes it**

| What                                                                                   | At the switch                                                                                                              | Before it, and by whom                                                                                                          |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `rust-release.yml`                                                                     | Takes the place of `standalone.yml` and gets the step that publishes                                                       | Done: it builds, starts, packs, installs, and publishes a preview after an approval. Done on `rust/switch-docs`: also a release |
| `release.yml`, Changesets                                                              | Is rewritten: `changeset publish` would publish the package in the root, which is the old version                          | Done on `rust/switch-docs`. It only keeps the version pull request and starts `rust-release.yml`                                |
| `release/contract.json`                                                                | Stays for names and members. `runner` and `crossBuilt` go: `npm/platforms.json` has them                                   | Done on `rust/switch-docs`                                                                                                      |
| `build-standalone.ts`, `scripts/standalone/`, `mac-archive-check.yml`                  | Go: they pack Node, or expect it. `npm/smoke.sh` has taken their place                                                     | Done on `rust/switch-docs`                                                                                                      |
| `generate-formula.mjs`                                                                 | Goes. `npm/formula.ts` is there                                                                                            | Done on `rust/switch-docs`                                                                                                      |
| `write-third-party-licences.ts`, `tsdown.config.ts`, `check:pack`                      | Go. `npm/licences.ts` is there. `tsdown.config.ts` goes with `src/`: some tests need its `dist/`                           | Done on `rust/switch-docs`                                                                                                      |
| `package.json` in the root                                                             | Stays for the tools and the docs, becomes `private`, and loses `bin`, `exports` and `files`. `dependencies` go with `src/` | Done on `rust/switch-docs`                                                                                                      |
| The checks that `main` requires: Format, Lint, Test, Build, Typecheck, Time and memory | Test, Build and Time and memory have to run the Rust program under the same names, or `main` is blocked                    | `rust.yml` isn't required today. The owner changes the rule                                                                     |
| `speed.yml`, `measure-*.ts`                                                            | Stay, and compare with the last release                                                                                    | `--build` takes a Rust program already. `measure-process.ts` imports from `src/`                                                |
| `windows-tests.yml`, `audit:check`, Dependabot                                         | The first goes with the old tests. The other two stay for tools and docs. `cargo deny` and `cargo` are set up              | Nothing                                                                                                                         |

**What the repository itself needs**

| What                                                                             | At the switch                                                                                                  | Before it, and by whom                                                                                                                       |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                                                                           | Stays unpublished, and goes one release later                                                                  | Everything below has to be free of it first                                                                                                  |
| The schema in `src/db.ts`                                                        | The files in `codemap_db/src/schema` become the source                                                         | They exist, and `rust-schema.test.ts` holds both equal. It goes at the switch                                                                |
| Golden queries, agent evals, recipe tests: `createCodemap()` or `src/db`         | Are rewritten: they start the program and read `--json`                                                        | Can be done now, against both versions                                                                                                       |
| `known-answers`, `search-questions`                                              | Stay: they ask a program. The second takes only a `dist/index.mjs` so far                                      | Can be done now                                                                                                                              |
| The docs site: `generated.ts`, `check-content.ts`, `real-answers.ts`             | Are rewritten: recipes, tables, tools and settings come from the program, not from `src/`                      | Done on `rust/switch-docs`. The program had all of it: `recipes --json`, the tools of `codemap mcp`, and the schema of the settings          |
| Docs pages: Install, Quickstart, Config, Gates, Schema, README                   | Name no Node 22.14 where none is needed, no compile cache, and another proxy                                   | Done on `rust/switch-docs`                                                                                                                   |
| `reference/api` and `typedoc.json`                                               | Go, with a redirect to the page about `--json`                                                                 | Done on `rust/switch-docs`                                                                                                                   |
| Numbers on the website and in `docs/benchmark.md`                                | Are measured again                                                                                             | With the release candidate, on a quiet machine                                                                                               |
| `docs/architecture.md`, `packaging.md`, `testing-coverage.md`, `CONTRIBUTING.md` | Are rewritten: they describe `src/`                                                                            | `packaging.md` and `CONTRIBUTING.md`: done on `rust/switch-docs`. The other two describe `src/` until it goes, and `architecture.md` says so |
| `templates/`                                                                     | Stays, both versions use it                                                                                    | Nothing                                                                                                                                      |
| `.agents/`, `AGENTS.md`, `.cursor/mcp.json`, `.vscode/mcp.json`                  | Are rewritten where they say `bun src/index.ts`                                                                | With the switch, not earlier: until then it's true                                                                                           |
| Hooks and `lint-staged`                                                          | Get `cargo fmt` and `cargo clippy` for `rust/`. Today they check no Rust. The pairs of `src/` and its tests go | The first part can be done now                                                                                                               |

**Outside of the repository:** the tap `stainless-code/homebrew-tap`, the page of the Action on the GitHub Marketplace, the npm settings for 20 packages, eight platforms first ([what the owner presses](./preview.md)), and the install scripts on stainless-code.com, which the docs deploy takes from here.

### The tests

`src/` has 340 test files. We ran all of them against the Rust program and noted which test asks it.

| Tests                                                              | At the switch                                                                                 | Before it                                                                                                                   |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 36 files only start the program (371 tests)                        | Stay, in a folder of their own, and start the Rust program directly                           | Can be done now                                                                                                             |
| 123 files start it and also call functions of `src/` (3,241 tests) | What asks the program stays, the rest goes                                                    | File by file. 573 tests in these two groups don't ask it themselves, so they prove little or nothing about Rust             |
| 12 files with shared cases (592 tests)                             | Go with `src/`. Their JSON files stay, as the expected answers                                | Write the last cases, because only the TypeScript version can. From then on, a person checks each new expected answer       |
| 169 files never start it (3,079 tests)                             | Go with `src/`. 16 of them build an index and read its rows: they stay, and start the program | [`unit-tests.md`](../../rust/tasks/unit-tests.md) says for each what holds its behaviour in Rust. **No line may be `open`** |
| `scripts/**/*.test.*`, `npm/*.test.ts`                             | Stay, as far as their scripts do                                                              | Those that import from `src/test-helpers` need the helpers in another place                                                 |

Until `src/` goes, the outside tests can still ask both versions.

### The open issues

Looked at on 31 December 2026: each open issue without #829 to #841, tried with the program of `rust/issues` on its own example and, where that says something, in real projects. "Solved" can be closed at the switch.

| Issue                                                                                                                                                                       | State                                                  | Proof, or what is left                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#828](https://github.com/stainless-code/codemap/issues/828) values of CSS variables                                                                                        | Solved                                                 | `50-values-as-written.css` has the ten values of the issue. In cal.com, Actual and typescript-eslint, all 1,588 values are what the file says. New: `content` and other properties without `--` were in the table too (189 rows there), and are gone                                                                                                       |
| [#820](https://github.com/stainless-code/codemap/issues/820) enum members that nothing reads                                                                                | Solved                                                 | `lessons/enums.json`, `not_found.rs`. In four projects, a text search finds no use of the 34 members that `unread-enum-members` lists. `impact State.Gone` names the reading lines                                                                                                                                                                         |
| [#816](https://github.com/stainless-code/codemap/issues/816) a replaced function in `{ run }`                                                                               | Solved                                                 | `codemap_impact/tests/replaced.rs`. cal.com, Actual, nest and typescript-eslint have 4,266 calls to a function through an object, and none loses its certainty by this                                                                                                                                                                                     |
| [#663](https://github.com/stainless-code/codemap/issues/663) start with a config file                                                                                       | Solved                                                 | 30 starts each of `show` with 300 files on a busy Mac, the fastest: 41 ms without a config file, 50 ms with `config.json`, 47 ms with `config.ts`. The issue has 64, 75 and 100 ms                                                                                                                                                                         |
| [#623](https://github.com/stainless-code/codemap/issues/623) changed often and badly tested                                                                                 | Solved                                                 | Recipe `files-by-untested-churn`, `churn.rs`. It leaves out what the coverage doesn't know, and says how many files that are                                                                                                                                                                                                                               |
| [#550](https://github.com/stainless-code/codemap/issues/550) bindings with less memory, [#549](https://github.com/stainless-code/codemap/issues/549) smaller worker results | Solved                                                 | The threads share their memory, so there are no worker results. vscode: 1.14 GB at the peak and 49 s, where the issues have 10 to 15.5 GB. The rows are compared in 17 projects                                                                                                                                                                            |
| [#496](https://github.com/stainless-code/codemap/issues/496) leftovers of the citation check                                                                                | Solved                                                 | `check-citations.test.ts`                                                                                                                                                                                                                                                                                                                                  |
| [#427](https://github.com/stainless-code/codemap/issues/427) how `verify` reads ids                                                                                         | Solved                                                 | Unit tests in `codemap_query/src/verify/citations.rs`, one of them for the time that a long text takes                                                                                                                                                                                                                                                     |
| [#401](https://github.com/stainless-code/codemap/issues/401) leftovers of the partial index                                                                                 | Solved, but for one point that we leave out on purpose | `affected` reads only the imports, also over MCP. A run that is killed or fails leaves the old index (`runs.rs`), and a partial index looks at its files again (`a_question_reads_only_the_files_that_it_needs`). A folder that can't be written to works. **Left out:** the first `impact` reads the whole project, 1.6 s of processor time in excalidraw |
| [#446](https://github.com/stainless-code/codemap/issues/446) a gate for copied code                                                                                         | Rest                                                   | `gates_of_copies.rs` has the ten cases of the issue. A gate on `clones` passes eight: a fix inside a copy and a copy that gets shorter count as new. A gate on `duplicates` passes all ten, but in 40 real merges here it stopped eight without a reason to act. The guide shows the first one and names its false alarm. The rest waits for #671          |
| [#480](https://github.com/stainless-code/codemap/issues/480) reports without citations                                                                                      | Rest                                                   | The text of the skill is there. Not proven: 4 of 5 real agents cite                                                                                                                                                                                                                                                                                        |
| [#779](https://github.com/stainless-code/codemap/issues/779) rare shapes in `impact`                                                                                        | Lane `better`                                          | Seen here: an object that is handed on, and `const s = hooks.save; s()`, still have no caller                                                                                                                                                                                                                                                              |
| [#766](https://github.com/stainless-code/codemap/issues/766) agents rarely ask codemap                                                                                      | Lane `servers`                                         | Not looked at here                                                                                                                                                                                                                                                                                                                                         |
| [#822](https://github.com/stainless-code/codemap/issues/822) Python                                                                                                         | Lane `python`                                          | Not looked at here                                                                                                                                                                                                                                                                                                                                         |
| [#671](https://github.com/stainless-code/codemap/issues/671) one engine for copied code                                                                                     | Open                                                   | The first trial missed its limit: 85 % of what it found are copies for an independent judge, and 97 % were asked for. Decided on 31 December 2026: it waits until after the release, on `rust/copies-trial`                                                                                                                                                |
| [#553](https://github.com/stainless-code/codemap/issues/553) only the kinds of data that a question needs                                                                   | Open                                                   | An index always holds every kind. With 1.14 GB for vscode, the reason for it is smaller: what is left is the size on disk, 143 MB for excalidraw                                                                                                                                                                                                           |
| [#684](https://github.com/stainless-code/codemap/issues/684) an agent sets codemap up and proves its worth                                                                  | Open                                                   | Nothing built                                                                                                                                                                                                                                                                                                                                              |
| [#624](https://github.com/stainless-code/codemap/issues/624) routes of NestJS                                                                                               | Open                                                   | [Its own plan](./framework-route-extraction.md)                                                                                                                                                                                                                                                                                                            |
| [#321](https://github.com/stainless-code/codemap/issues/321) GitHub Marketplace                                                                                             | Open                                                   | Needs the owner, see [its plan](./github-marketplace-action.md). The docs already begin with a small workflow                                                                                                                                                                                                                                              |
| [#299](https://github.com/stainless-code/codemap/issues/299) split two large modules                                                                                        | Close when `src/` goes                                 | Both modules are part of `src/`                                                                                                                                                                                                                                                                                                                            |

**What we would write when they close.** "The next version" becomes its number.

- **#828:** In the next version, `value` is what the file says: `45deg`, `calc(…)`, `oklch(…)`, and `rgb(0 0 0 / 0.1)` with its transparency. The table also no longer lists properties without `--`, such as `content`. We compared all 1,588 variables of three public projects with their files. The first question after the upgrade builds the index again.
- **#820:** The next version has the recipe `unread-enum-members`. It lists members whose name nothing reads, and says why it isn't sure, for example when the whole enum is handed on. `codemap impact State.Gone` names the lines that read a member.
- **#816:** In the next version, a function that is replaced through its object (`m.run = other`, `Object.assign`, `delete`) no longer has a certain caller there. The call is listed as one that may lead to it.
- **#663:** codemap is one program in the next version and doesn't start Node any more, except for a `config.ts` with code in it. With 300 files, the fastest of 30 starts took 41 ms without a config file and 47 ms with a `config.ts`, less than the starts differ among themselves.
- **#623:** The next version has the recipe `files-by-untested-churn`: files that change often, with little of their code run by tests. It needs a coverage report. Files that the report doesn't name are left out, and the answer says how many.
- **#550 and #549:** The next version is written in Rust. Its threads share their memory, so nothing is sent between workers. The first index of vscode took 49 s with 1.14 GB at the peak.
- **#496:** Done: an empty argument prints the usage, a project with a `config.ts` is refused because the check would run its code, and a test holds the exact text.
- **#427:** Both gaps are closed in the next version. An id with one underscore too many is reported as malformed instead of being skipped, and names such as `my__sig_…` aren't taken for ids.
- **#401:** In the next version, `affected` without an index reads only the imports, over MCP too. A run that is interrupted leaves the old index as it was, and other programs can read it meanwhile. One point stays as it is: the first `impact` reads the whole project. That took 1.6 s of processor time in excalidraw, too little for a second way to answer.
- **#299:** Both modules are gone, together with the TypeScript version.

### What can't be taken back

- **A version on npm.** Its number is used up, and after 72 hours it can hardly be removed. The names of the platform packages are taken for good.
- **Whoever got it.** `latest` can point to 0.18.1 again within a minute, but `npx` and agents with `@latest` have used the new one by then.
- **Published answers.** Once the types of the `--json` answers are out, a change breaks somebody.
- **The deletion of `src/` isn't one of these:** it stays in Git. What gets lost is the comparison, because the shared cases can't be written again after that.

All else can be undone: the tap, the tag of the Action, the installers (they take a version), the docs, and the index of a project.

### Decisions for the switch

These need the owner, or a lane that takes them:

1. **Decided on 30 December 2026: a preview under the tag `next` comes first.** npm, the trust between npm and GitHub, and `install.ps1` can't be tried in any other way. It uses the real name, and its numbers are gone afterwards. [What the owner presses](./preview.md), with `0.19.0-next.0` as a proposal.
2. **Decided on 30 December 2026: no signing with Apple or Microsoft,** as with 0.18.1 and most tools of this kind. macOS needs an ad-hoc signature, which the build makes without an account. Only an archive that somebody downloads with a browser gets a warning. If people report that it stops them: Apple's programme costs 99 USD a year, and the [SignPath Foundation](https://signpath.org/terms) signs open source for Windows for free, once it is released.
3. **Decided on 31 December 2026: the preview has the eight platforms that pass all tests, the release all 19.** All of them build and start on GitHub, OpenHarmony only on the C library of Alpine.
4. **Whether a pin may still name a version before Rust.** `codemap_pin` starts those with the Node from their archive. That code exists only for old versions. Without it, codemap would say that the project pins a version from before, and which file to change.
5. **Decided on 31 December 2026: the release waits for Python and Go,** until both meet [the bar](#when-a-language-is-done). Rust, Vue and Java follow in later versions. The preview doesn't wait.

### The order

Each step can be taken back until step 6, and only then does it reach everybody.

| Step | What                                                                                                                                                                                 | Back                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 1    | `feat/any-codebase` goes to `main`. Nothing is published, and 0.18.1 can still be released from there                                                                                | Revert the merge                                                                                                              |
| 2    | Scripts, golden queries and docs generators ask the program instead of `src/`. They run against both versions                                                                        | Revert one by one                                                                                                             |
| 3    | `rust-release.yml` runs on GitHub by hand, without publishing. Installers, formula and Action are tried with its files                                                               | Nothing to do                                                                                                                 |
| 4    | The platform packages are published for the first time, by hand, and get their trust. Nothing leads to them                                                                          | `npm deprecate`. The names stay taken                                                                                         |
| 5    | **Preview:** the workflow publishes a version under `next`. The release test and our own projects use it for some time                                                               | Move `next`. `latest` was never touched, and the release on GitHub is a pre-release, which the installers skip                |
| 6    | **The switch:** platforms first, then wait until npm serves each one, the main package last, as `latest`. In the same pull request: the root package becomes private, and the checks | `npm dist-tag add @stainless-code/codemap@0.18.1 latest`                                                                      |
| 7    | Archives, installers, tap and the tag of the Action, one after the other, each tried before the next                                                                                 | Each on its own: the old formula, the old tag, and 0.18.1 marked as the latest release on GitHub, which the installers follow |
| 8    | Docs, README and website                                                                                                                                                             | Deploy the old commit                                                                                                         |
| 9    | One release later: `src/`, its tests and its packages go                                                                                                                             | Git has it                                                                                                                    |

Step 7 comes after npm and not with it, because the Action and the tap would otherwise fail if npm has a problem.

### What must be true before step 6

- [ ] `bun rust/tasks/count-outside.ts` says `Open: 0`, and the owner has read [`wanted-differences.md`](../../rust/tasks/wanted-differences.md). The differences stand in the release notes
- [ ] No line in [`unit-tests.md`](../../rust/tasks/unit-tests.md) is `open`, and nothing important is left without a Rust test
- [ ] The [limits after stage 4](#limits-set-before-we-start) hold, and no everyday job is over its limit, measured against 0.18.1 on a quiet machine
- [ ] The release test passes with the packages as npm has them, not with a build from the checkout: on macOS, Linux and Windows, with an upgrade from 0.18.1 and the way back
- [ ] `bun run known-answers` has no case that got worse
- [ ] `rust/tasks/sweep.ts` finds nothing new in the projects that codemap doesn't know, made and real ones
- [ ] Every platform of the release has run on a real machine or an emulator. The eight of the first group have passed all tests there
- [x] Agents that 0.18.1 has set up start the new version and get an answer
- [ ] `defineConfig`, the types of the settings and those of the `--json` answers are in the package, and a `config.ts` from 0.18.1 passes the type check
- [ ] Each line of [What breaks](#what-breaks) stands in the changelog, and is still true
- [ ] The way back was tried once with the preview, from npm down to the index
- [ ] Somebody who wrote none of it has reviewed the parts that write: `apply`, `rename`, `agents install`, the lock, the updates and the download of a pinned version
- [ ] The owner has given the last OK, with these results in front of them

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
- **An old server beside a new version.** A server in Rust refuses an index with a higher number than its own. 0.18.1 doesn't, so its servers have to be stopped before the upgrade ([What breaks](#what-breaks)). And a first run after an upgrade that is stopped halfway must leave something that works.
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
