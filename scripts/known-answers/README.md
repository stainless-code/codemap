# Known answers

Questions about public projects at fixed commits, with answers that don't come from codemap. The runner asks codemap each question with one command and counts. Run it before a release, and by hand. It isn't part of `bun run check` or CI.

```sh
bun run build
bun run known-answers                      # this repository, all projects
bun run known-answers --project nest       # one project
bun run known-answers --package 0.15.0     # a version from npm, a .tgz or a folder
```

Clones and installed versions stay in `codemap-known-answers` in the temp folder.

## The rules

Change a rule only together with a new `last-release.json`.

- **Right**: an item of the answer that codemap lists.
- **Missing, warned**: an item that codemap doesn't list, while the same reply says that something may be missing and names the place: its file is under `possible_calls` or `not_checked`. Where a warning counts uses but places only the first one (`passed_on`, `in_components`), each other use excuses one missing item.
- **Missing, silent**: every other missing item. This is the worst mistake, because nobody looks for it. A general sentence, a count of functions with the same name or `places_left_out` doesn't make it a warned one.
- **Wrong**: an item that codemap lists and that isn't in the answer. The places in a warning aren't items.
- A case with an empty answer is right when codemap lists nothing.
- Codemap often names a method without its class. `file#create` fits `file#Router.create` of the same file.
- An item in a list, such as `["file#Hyperlink", "file#handleSubmit"]`, is one item with more than one right name: the use is in a named function inside the other one, or in a constant at the top of the file, which codemap calls `(top)`.
- Uses in tests, samples, examples and benchmarks aren't judged unless the case says `with_tests`.
- When a command fails, isn't there in that version or prints no list, the case has no answer. Its numbers are `null`, never 0.
- **Worse than the last release**: fewer right items, more silent ones, more wrong ones, or no answer where there was one. The run then ends with 1 and names the case. A new case isn't compared.

## Add a case

Add one file to `cases/`. The name of the file is the name of the case.

| Field        | What it holds                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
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

After a release, write its numbers with `bun run known-answers --package <version> --save`.

## What isn't asked

**Codemap can't know** because only a test run or the compiler tells:

- Which tests turn red after a change, and which copies of a function a test keeps the same.
- Which files stop compiling when a parameter, a property or a method becomes required.

**No single command answers it**, so it isn't a case:

- Where a property with a common name, such as `name` or `status`, is read or set.
- Which containers load a module through the loaders of other modules. The first step, who imports the module, is a case.

**Not covered yet**: a package that is used but missing from a `package.json`.
