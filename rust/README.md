# Codemap in Rust

The next version of codemap, built beside the TypeScript version in `../src`. Users don't get it yet. Why, and in which order: [the plan](../docs/plans/rust.md).

```text
apps/codemap            the program
crates/codemap_agents   what coding agents get: `agents install`, the skill and the rule
crates/codemap_answers  what every answer needs: opening the index, SQL, errors, tables and JSON
crates/codemap_changes  what a change does: facts for a review, gates, the comment of a pull request
crates/codemap_clones   copied code
crates/codemap_commits  other commits: what changed since then, and their index
crates/codemap_coverage test coverage, from the report of a test runner
crates/codemap_crates   where a path of Rust leads, and what a type of Rust has
crates/codemap_css      stylesheets
crates/codemap_db       the index: schema, opening it, replacing it, the rows of a file
crates/codemap_edits    apply and rename: the only part that changes files of other people
crates/codemap_disk     notes what a look at the project depended on
crates/codemap_glob     finds files by patterns
crates/codemap_impact   who calls what, the way from one function to another, what is around a symbol
crates/codemap_index    a full run: reads all files and fills the index
crates/codemap_js       TypeScript and JavaScript, and the scripts in Vue, Svelte, Astro and MDX
crates/codemap_loads    which files a text loads without an import: workers, mocks, setups of tests
crates/codemap_lockfiles which packages differ between two lock files
crates/codemap_mentions which texts name a file that nothing imports
crates/codemap_modules  where imports lead, packages, cycles, re-exports
crates/codemap_names    which name means what, and who calls whom
crates/codemap_plan     which files a run of a recipe needs: --print-plan
crates/codemap_pin      the version that a project wants: finds, downloads and starts it
crates/codemap_project  root, config, Git, and which files count
crates/codemap_python   Python files
crates/codemap_rust     Rust files
crates/codemap_serve    `mcp` and `serve`: the tools for agents and scripts
crates/codemap_query    `query`: asks a question, and what is done with its rows. `verify`
crates/codemap_recipes  the recipes of codemap and of a project, with their parameters
crates/codemap_search   `search` for a text and the function around it, `show`, `file`, `context`
crates/codemap_text     what JavaScript does its own way, TODO notes, suppressions
crates/codemap_types    the types of the answers for other languages: npm/codemap/types
crates/codemap_watch    notices that files may have changed
tasks/compare.ts        compares two indexes row by row
tasks/extract           prints what single files hold, for the comparison
tasks/modules           fills the part of codemap_modules in an index again
tasks/moves.ts          moves files and folders of a project at random and back, with `tsc` as the judge
tasks/names             runs codemap_names on an index, and on shaken ones
tasks/renames-checked.ts
                        renames random things in a project and back, with `tsc` as the judge
tasks/sweep.ts          asks hundreds of questions about projects that codemap doesn't know
tasks/updates.ts        edits a project at random; an updated index has to equal a new one
../npm                  the list of platforms, the npm packages, archives and the formula
```

How it is built for each platform and reaches people: [packaging](../docs/packaging.md#the-rust-version).

## Work on it

`rust-toolchain.toml` pins the compiler; rustup installs it by itself. The other tools: `just init`.

```bash
just ready   # everything that CI checks
just test    # the Rust tests, and the same cases with the TypeScript version
just cases   # write the expected rows again, after a fix in TypeScript
just types   # the types of the npm package again, after a change of an answer
just fast    # a quick build that is nearly as fast as a release
just pack <programs> <out>   # npm packages, archives and the formula, from built programs
just outside src/cli/cmd-show.test.ts   # tests of the TypeScript version, asked of the Rust program
just tidy    # delete old builds, keep the latest
just clean   # delete all build files
```

Build files grow quickly. Tidy up when a piece is finished, and delete only what is yours: `CARGO_HOME` is shared by all who work on this machine.

## Windows

A test runs on every platform unless Windows has nothing that it could test. Links are made with `tasks/link.rs`. Left out there:

| Test                                                                                                    | Why                                                                                           |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `servers.rs`: a server that is told to end, and a client that leaves                                    | Nothing like SIGTERM: Windows ends a program without asking it                                |
| `codemap_edits`: permissions stay, a folder that nobody may write to; in `edits.rs` only the last lines | No permissions as in Unix. A file that is only for reading has a test for all                 |
| `codemap_commits`: a state folder that nobody can write to                                              | The same                                                                                      |
| `codemap_commits`: a line break in the name of a file, there `src/-b.ts`                                | Windows doesn't allow it. `nul.ts` and `a:b.ts` neither, so no case may have a file like that |

The other way round, `console.rs` is only for Windows. Three of its tests are ignored, because a window can open: `cargo test -p codemap --test console -- --ignored`.

## How it is written

The settings follow [oxc](https://github.com/oxc-project/oxc), [Vite+](https://github.com/voidzero-dev/vite-plus) and [rolldown](https://github.com/rolldown/rolldown), the style [BeautifulRust](https://github.com/morganlinton/BeautifulRust). What isn't obvious from `Cargo.toml` and `.clippy.toml`:

- **The TypeScript version decides.** The same input gives the same rows. If it is wrong, Rust does it right, and the README of the crate lists the difference.
- **A crate for each job,** and a new one as soon as a crate has two. Only what another crate needs is `pub`.
- **JavaScript has its own spaces, line breaks, numbers and columns.** `codemap_text` knows them. Clippy refuses `str::trim` and `str::lines`.
- **A row never depends on the order of a hash map.** Clippy warns when one is walked through.
- **A lint is silenced** only with `#[expect(…, reason = "…")]`, on the smallest item.
- **No `unsafe`** of our own.
- **Panics are bugs, but they stay alive.** The release unwinds, because a parser of others may panic on a strange file, and that file must not end the run. oxc aborts instead.
- **Cases before unit tests.** A stylesheet in `tests/cases` is tested with both versions. A unit test is for what a case can't show. Small projects are in `apps/codemap/tests/projects.json`: both versions index them, and have to say and store the same. What a command prints is in `apps/codemap/tests/commands`: write the steps and the arguments, `just cases` fills in the answers.
