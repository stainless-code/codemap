# Known answers

Questions about public projects at fixed commits, with answers that don't come from codemap. The runner asks codemap each question with one command and counts. Run it before a release, and by hand. It isn't part of `bun run check` or CI.

```sh
bun run build
bun run known-answers                      # this repository, all projects
bun run known-answers --project nest       # one project
bun run known-answers --package 0.15.0     # a version from npm, a .tgz or a folder
```

Clones and installed versions stay in `codemap-known-answers` in the temp folder.

Read the numbers by kind of question, not the total: 27 of the 77 cases ask the same thing, which files use a component of cal.com, and most of them hang on `lazy(() => import(…))`. One fix there moves the total a lot.

**Python** has cases of its own in `python/`, for the Rust version: `bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/python`. They ask what level 1 of [the plan](../../docs/plans/rust.md#levels-of-a-language) promises: what is in a file, tests, copied code, imports as they are written and calls by name. They were written before the first line of the extractor.

The 50 cases about Flask, Healthchecks, OpenTelemetry and aiohttp ask for level 2: who calls a function, who imports a file, what a change reaches, what nobody uses. They were written before the first line that follows an import, and by three judges. `found` names the one of each case:

- **Where an import leads:** Python's own finders (`importlib.machinery`), which look for files and run nothing. Compared with `git grep`.
- **Who uses a name:** the language server of basedpyright, asked for all references. It misses uses in packages that share a folder without `__init__.py`, so Python's `ast` has completed those of OpenTelemetry.
- **Who gets a fixture:** Python's `ast` and the rule that pytest documents.

**Rust** has 85 cases in `rust/`, about ripgrep, tokio, crates.io and codemap itself. They were written before the first line of the extractor, for level 1 and level 2. Nothing of these projects ran for them: no Cargo, no build script, no macro.

- **Who uses a name:** `rust-analyzer scip`, with a `rust-project.json` made from `cargo metadata --no-deps`. Given a `Cargo.toml`, it would run build scripts. It misses uses in the arguments of a macro of another package, such as `assert_ok_eq!(save(), 1)`, and all code for another system or `cfg`. So every other place with the word was read by hand, and those that are uses are in the answers.
- **What is in a file:** `syn`, because rust-analyzer's parser may be the one that codemap uses.
- **What nobody uses:** `rustc` for this repository, and a search for the word in the others.

A file "names something" of another one by `use` or by a path. The `mod` line that makes it a part of the crate doesn't count: each file has one, and with it every `use super::*` would be a ring.

**A case that was changed** after codemap had answered it says so in `changed`: when, what and why. All others are as they were before codemap saw the question.

**Go** has its cases in `go/`, asked the same way. They ask for level 1 in cobra, gin, Prometheus and Hugo, and were written before the first line of the extractor. The judges are `go/ast` of Go 1.27 and `gocognit`.

The 101 cases about fsnotify, gin, fzf, etcd and opentelemetry-go ask for level 2, and were written before the first line that follows an import: callers of functions and methods, who implements an interface, which files use a file, which tests a change reaches, what nobody uses. The symbols were drawn at random, by rules that were set before. The judge is Go's type checker, through [`judge/main.go`](go/judge/main.go) with `golang.org/x/tools` v0.54.0 and Go 1.27.5. It looks at each project once for each system and build tag that the question names, and the answer has the uses of all of them: `staticcheck` on a Mac calls a function of fsnotify unused that Windows and Linux need. The lists of unused functions were compared with `staticcheck` 2026.2.2.

**Java** has its cases in `java/`, asked the same way. They ask for level 1 in gson and JUnit. The judges are javac's own parser, PMD for the cognitive complexity, and the text of the files.

The 115 cases with `draw.ts` in `found` ask for level 2 in gson, commons-lang and JUnit, and were written before the first line that follows a name. The judge is javac's analysis (JDK 17.0.21), through [`judge/Links.java`](java/judge/Links.java) with the libraries of the projects. [`judge/draw.ts`](java/judge/draw.ts) draws the questions, and its rules were set before. Where a library was missing, the compiler doesn't know some calls: no question is about a method with such a name.

`bun scripts/known-answers/java/judge/draw.ts <project> <links.txt>` draws them, always the same ones, by rules that were set before codemap had answered anything:

- Methods outside of tests with 1 to 15 callers. All overloads of a type count as one. None whose name stands in a call that the compiler can't decide.
- The same number of each kind: a name that other types have too, overloads, a method of an interface, one that is also used as `Type::method`, and any.
- Types with 1 to 15 types right below them, and files that 1 to 20 others use.
- Files that at most 40 files with tests reach, over any number of uses.
- The answer names all that call a method or pass it on. Overloads count as one, so none of them is a caller of the others. Where nobody calls it, codemap names the line and not the function.

`bun scripts/known-answers/java/judge/compare.ts <index.db> <links.txt>` compares all links of a project with the same analysis, wrong ones and missing ones apart. Only files that both have read count:

- A link into a file that the judge hasn't read, such as another copy of a module, is wrong.
- A constructor that nobody has written, and that of `new Base() { … }`, stand for the type.
- Without the type of an argument, the judge can't choose between overloads, so such a call isn't compared.
- What a record has without a word about it isn't compared, because the judge has no place for it.
- For one of several overloads, codemap says the type and the name. The judge says which one, and only type and name are compared.

## The rules

Change a rule only together with a new `last-release.json`.

- **Right**: an item of the answer that codemap lists. One listed function counts for one item, also when several have the same name.
- A row with the edge `created_by` or `creates` is neither right nor wrong: it says itself that it is no call.
- A row with the edge `used_by` is a use without a call. For a list of functions, which asks for callers, it is a place that a reader finds. For files, such as those that use a component, it counts like any other row.
- **Missing, warned**: an item that codemap doesn't list, while a warning of the same reply (`possible_calls` or `not_checked`) names its place, so that a reader finds it. The place must fit the item: the function or the line for a list of functions, the line for lines, the file for files. One place excuses one item.
- **Missing, silent**: every other missing item. This is the worst mistake, because nobody looks for it. "11 uses aren't in the list, the first one is here" excuses the first one only. A count, a general sentence, a name or another function in the same file excuses nothing.
- **Wrong**: an item that codemap lists and that isn't in the answer. The places in a warning aren't items.
- A case with an empty answer is right when codemap lists nothing.
- Codemap often names a method without its class. `file#create` fits `file#Router.create` of the same file.
- An item in a list, such as `["file#Hyperlink", "file#handleSubmit"]`, is one item with more than one right name: the use is in a named function inside the other one, or in a constant at the top of the file, which codemap calls `(top)`. A line is a name too: `["file#Class.create", "file:26"]` is warned when a warning names only that line.
- Uses in tests, samples, examples and benchmarks aren't judged unless the case says `with_tests`.
- When a command fails, takes longer than `--timeout`, isn't there in that version or prints no list, the case has no answer. Its numbers are `null`, never 0.
- **Worse than the last release**: fewer right items, more silent ones, more wrong ones, or no answer where there was one. The run then ends with 1 and names the case. A new case isn't compared.

## Add a case

Add one file to `cases/`. The name of the file is the name of the case. This is all of `cases/nest-implements-logger.json`:

```json
{
  "kind": "implementers",
  "question": "Which classes, tests left out, name the interface `LoggerService` (packages/common/services/logger.service.ts) after `implements`?",
  "project": "nest",
  "ask": {
    "codemap": [
      "query",
      "--json",
      "--recipe",
      "type-descendants",
      "--params",
      "symbol_name=LoggerService,file_path=packages/common/services/logger.service.ts,kind=class,max_depth=1"
    ]
  },
  "unit": "functions",
  "answer": [
    "packages/common/services/console-logger.service.ts#ConsoleLogger",
    "packages/common/services/logger.service.ts#Logger"
  ],
  "found": "TypeScript language service (type of each `implements`)"
}
```

| Field        | What it holds                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `kind`       | The row of the table it counts in: one of `KINDS` in `judge.ts`                                                                   |
| `question`   | What a user wants to know                                                                                                         |
| `project`    | A name from `projects.json`                                                                                                       |
| `ask`        | The command for each tool. The runner asks only `codemap` for now; another tool gets its own key and its own reader in `judge.ts` |
| `unit`       | What one item is: `functions` (`file#Class.method`, `file#(top)` for code outside functions), `files`, `lines` or `names`         |
| `answer`     | All right items, `[]` for a clean case                                                                                            |
| `found`      | How the answer was found. Never with codemap                                                                                      |
| `only`       | Judge only items that match this pattern                                                                                          |
| `among`      | Judge only these items: the hand-checked rows of a long list, both the right and the wrong ones                                   |
| `with_tests` | Judge uses in tests too                                                                                                           |

Find the answer with the TypeScript language service, `git grep` or by reading, and check it a second way. When codemap and the answer differ, read the code: the answer can be wrong too.

What must hold:

- Each item of the answer is judged: it fits `only`, is in `among`, and isn't in a test unless the case says `with_tests`.
- A function that only defines or overrides the name isn't a caller.
- The project is in `projects.json`, at a fixed commit.

Check the files with `bun test scripts/known-answers`, then ask the new question with `bun run known-answers --project <name>`.

## Save the numbers of a release

After a release, run `bun run known-answers --package <version> --save`. It compares with the old numbers first. When a case is worse or has no answer any more, it ends with 1 and writes nothing. After you have read why, `--accept-worse` writes them.

## What isn't asked

**Codemap can't know** because only a test run or the compiler tells:

- Which tests turn red after a change, and which copies of a function a test keeps the same.
- Which files stop compiling when a parameter, a property or a method becomes required.

**No single command answers it**, so it isn't a case:

- Where a property with a common name, such as `name` or `status`, is read or set.
- Which containers load a module through the loaders of other modules. The first step, who imports the module, is a case.

**Not covered yet**: a package that is used but missing from a `package.json`.
