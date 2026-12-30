# Unit tests that go with `src/`

169 files with 3079 tests call functions of the TypeScript version and never start codemap. Before `src/` goes, each needs an answer: does Rust have the same behaviour, and which test holds it? This file goes at the switch.

**In Rust** is one of these:

- `open`: nobody has looked yet
- `yes`: a shared case, a Rust test or a test from outside checks it. The last column names it
- `partly`, `no`: the last column says what is missing
- `gone`: Rust has nothing like it. The last column says why

Whoever takes a file gives its inputs to the Rust program first. Where the answer is wrong, the lane that owns the code gets a finding. Where it is right, a test is written only if the behaviour matters to somebody who uses codemap. No tests about the code inside.

File names leave out `src/` and `.test.ts`.

## servers

| File                               | Tests | What it tests                                          | In Rust | Where, or what is missing |
| ---------------------------------- | ----- | ------------------------------------------------------ | ------- | ------------------------- |
| `application/mcp-tool-allowlist`   | 6     | Which tools a server offers (`CODEMAP_MCP_TOOLS`)      | open    |                           |
| `application/mcp-tool-annotations` | 7     | What each tool says about reading and writing          | open    |                           |
| `application/output-budget`        | 14    | How much source text an answer may carry               | open    |                           |
| `application/resource-handlers`    | 10    | `codemap://` resources                                 | open    |                           |
| `application/serve-bind-policy`    | 13    | Which addresses need a token                           | open    |                           |
| `application/session-lifecycle`    | 7     | A server ends with its client                          | open    |                           |
| `application/tool-handlers`        | 59    | Arguments and answers of each tool                     | open    |                           |
| `application/watch-policy`         | 6     | When a server follows the files                        | open    |                           |
| `application/watcher`              | 36    | Which changed files count, and when it runs            | open    |                           |
| `application/outer-files`          | 7     | Files outside of the project that the index depends on | open    |                           |
| `application/index-lock`           | 10    | One writer at a time                                   | open    |                           |
| `application/index-freshness`      | 14    | What an answer says about an index that is behind      | open    |                           |
| `application/query-freshness`      | 2     | A lookup that waits for an update                      | open    |                           |
| `cli/cmd-mcp`                      | 9     | Options of `codemap mcp`                               | open    |                           |
| `cli/cmd-serve`                    | 25    | Options of `codemap serve`                             | open    |                           |
| `cli/cmd-watch`                    | 14    | Options of `codemap watch`                             | open    |                           |
| `codemap-invocation`               | 25    | How `agents install` writes the command                | open    |                           |
| `end-with-parent`                  | 1     | A process ends after its parent was killed             | open    |                           |
| `process-alive`                    | 2     | Whether the owner of a lock still runs                 | open    |                           |
| `sqlite-busy`                      | 5     | A second try while another program writes              | open    |                           |

## python

| File                                  | Tests | What it tests                                      | In Rust | Where, or what is missing |
| ------------------------------------- | ----- | -------------------------------------------------- | ------- | ------------------------- |
| `application/affected-engine`         | 11    | `affected`: paths from Git, tests to run           | open    |                           |
| `application/bindings-engine`         | 9     | Which declaration a name means                     | open    |                           |
| `application/call-resolver`           | 10    | Which function a call reaches                      | open    |                           |
| `application/constructor-param-scope` | 14    | Parameters of a constructor                        | open    |                           |
| `application/enclosing-symbols`       | 31    | Which function a hit is in                         | open    |                           |
| `application/graph-edges`             | 43    | `import()`, `require`, barrels, namespaces         | open    |                           |
| `application/heritage-resolver`       | 52    | `extends` and `implements` across files            | open    |                           |
| `application/impact-engine`           | 43    | `impact`: callers, cycles, limits                  | open    |                           |
| `application/impact-text`             | 4     | `impact` as text: one and many                     | open    |                           |
| `application/line-code`               | 4     | The line of source beside a caller                 | open    |                           |
| `application/namespace-incremental`   | 24    | Namespaces after an update                         | open    |                           |
| `application/object-function-calls`   | 107   | Functions in const objects                         | open    |                           |
| `application/test-globals`            | 2     | `describe` and `it` that come from the test runner | open    |                           |
| `application/trace-engine`            | 17    | `trace` and `explore`                              | open    |                           |
| `application/type-and-value`          | 28    | A name that is a type and a value                  | open    |                           |
| `cli/cmd-impact`                      | 16    | Options of `impact`                                | open    |                           |
| `cli/cmd-impact-never-complete`       | 2     | `impact` says when its list isn't complete         | open    |                           |
| `cli/rename-alias`                    | 28    | Options of `rename`                                | open    |                           |
| `extractors/heritage`                 | 7     | `extends` and `implements` in one file             | open    |                           |
| `extractors/references`               | 45    | Where names are used                               | open    |                           |

## query

| File                              | Tests | What it tests                                      | In Rust | Where, or what is missing |
| --------------------------------- | ----- | -------------------------------------------------- | ------- | ------------------------- |
| `api`                             | 42    | `createCodemap()`                                  | open    |                           |
| `api-ephemeral`                   | 32    | An index in memory only                            | open    |                           |
| `runtime`                         | 8     | One project per process, folders that are left out | open    |                           |
| `application/answer-notes`        | 1     | Notes in a header of HTTP                          | open    |                           |
| `application/bundled-files`       | 4     | Which files are built by a bundler                 | open    |                           |
| `application/index-engine`        | 6     | How `query` prints rows                            | open    |                           |
| `application/output-formatters`   | 95    | SARIF, annotations, Mermaid, diff, badge           | open    |                           |
| `application/phase-recorder`      | 1     | Phases of `--performance`                          | open    |                           |
| `application/query-baseline`      | 13    | Comparing with saved rows                          | open    |                           |
| `application/query-engine`        | 20    | Read-only SQL, limits, batches                     | open    |                           |
| `application/read-snapshot`       | 3     | Answers from one state of the index                | open    |                           |
| `application/resolution-coverage` | 7     | How many imports lead somewhere                    | open    |                           |
| `application/state-dir`           | 19    | `.codemap/`, its `.gitignore`                      | open    |                           |
| `cli/aliases`                     | 7     | Short commands for recipes                         | open    |                           |
| `cli/cmd-query`                   | 98    | Options of `query`                                 | open    |                           |
| `db`                              | 23    | Tables and what a rebuild keeps                    | open    |                           |
| `disk-answers`                    | 5     | Asking the disk once                               | open    |                           |
| `disk-spelling`                   | 1     | Names of files as the disk writes them             | open    |                           |
| `glob-match`                      | 6     | Globs                                              | open    |                           |
| `glob-sync`                       | 9     | Finding files by globs                             | open    |                           |
| `group-by`                        | 44    | `--group-by`: owner, folder, package               | open    |                           |
| `memory-sampler`                  | 6     | Memory in `--performance`                          | open    |                           |
| `rust-schema`                     | 7     | The schema of both versions is equal               | open    |                           |
| `sqlite-db`                       | 6     | Opening an index                                   | open    |                           |
| `sqlite-statements`               | 14    | Splitting SQL into statements                      | open    |                           |

## edits

| File                                 | Tests | What it tests                                | In Rust | Where, or what is missing |
| ------------------------------------ | ----- | -------------------------------------------- | ------- | ------------------------- |
| `application/apply-command-template` | 4     | The command that a recipe suggests           | open    |                           |
| `application/apply-engine`           | 63    | Writing edits, or refusing them              | open    |                           |
| `application/apply-policy`           | 10    | Which recipes may write                      | open    |                           |
| `application/apply-row-schema`       | 1     | The rows that `apply` takes                  | open    |                           |
| `application/apply-run`              | 7     | `apply --commit`                             | open    |                           |
| `application/path-containment`       | 15    | No reading or writing outside of the project | open    |                           |
| `diff-rows`                          | 6     | Comparing rows                               | open    |                           |
| `line-edits`                         | 23    | Several edits in one line                    | open    |                           |
| `path-containment`                   | 3     | No indexing outside of the project           | open    |                           |

## changes

| File                            | Tests | What it tests                                         | In Rust | Where, or what is missing |
| ------------------------------- | ----- | ----------------------------------------------------- | ------- | ------------------------- |
| `application/base-cache`        | 58    | Checkouts of other commits                            | open    |                           |
| `application/base-from-index`   | 21    | The index of a base, made from the one of the project | open    |                           |
| `application/boundary-rules`    | 7     | Rules between folders                                 | open    |                           |
| `application/churn-file`        | 8     | Churn from a file                                     | open    |                           |
| `application/churn-ingest`      | 39    | Churn from Git                                        | open    |                           |
| `application/decision-surface`  | 25    | What `gate` and citations count as a change           | open    |                           |
| `application/get-changed-files` | 6     | Changed files since the last index                    | open    |                           |
| `application/row-groups`        | 1     | Renamed files in a comparison                         | open    |                           |
| `application/rule-packs`        | 22    | Own rules                                             | open    |                           |
| `file-churn`                    | 3     | Recipes about churn                                   | open    |                           |
| `git-changed`                   | 27    | `--changed-since`                                     | open    |                           |
| `repo-paths`                    | 21    | A project in a subfolder of a repository              | open    |                           |
| `test-helpers/git-env`          | 3     | Git variables of a hook                               | open    |                           |

## updates

| File                                | Tests | What it tests                                | In Rust | Where, or what is missing |
| ----------------------------------- | ----- | -------------------------------------------- | ------- | ------------------------- |
| `application/behavioral-persist`    | 14    | Decorators in the index                      | open    |                           |
| `application/import-cycles`         | 2     | Cycles, and when they are looked for again   | open    |                           |
| `application/incremental-derived`   | 2     | Derived tables after an update               | open    |                           |
| `application/index-fingerprint`     | 33    | What makes an index too old                  | open    |                           |
| `application/new-index-choice`      | 7     | A new index, or an update                    | open    |                           |
| `application/old-index`             | 9     | What stays of an old index                   | open    |                           |
| `application/package-mentions`      | 2     | Packages in scripts and configs              | open    |                           |
| `application/parse-errors`          | 4     | Files that can't be read                     | open    |                           |
| `application/pick-files`            | 62    | Which files belong to the project            | open    |                           |
| `application/query-planner`         | 15    | A partial index for one question             | open    |                           |
| `application/run-index`             | 39    | A full run and an update                     | open    |                           |
| `application/scoped-index`          | 23    | Indexing some files                          | open    |                           |
| `application/tracked-exceptions`    | 13    | Files that Git has in ignored folders        | open    |                           |
| `application/update-equals-rebuild` | 68    | An update gives the same rows as a new index | open    |                           |
| `application/worktree-index`        | 30    | A new worktree takes over an index           | open    |                           |
| `own-packages`                      | 3     | Packages of the project                      | open    |                           |
| `own-source`                        | 3     | The source behind a build                    | open    |                           |
| `resolver`                          | 9     | Where imports lead                           | open    |                           |
| `tsconfig`                          | 50    | Files and paths of a tsconfig                | open    |                           |
| `version-range`                     | 33    | Which version of a package fits              | open    |                           |

## copies

| File                                                | Tests | What it tests                                   | In Rust | Where, or what is missing                                                                                                                                                |
| --------------------------------------------------- | ----- | ----------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `adapters/builtin`                                  | 6     | Which reader takes a file                       | yes     | `apps/codemap/tests/commands/languages.json`                                                                                                                             |
| `application/clone-detection`                       | 14    | Finding copied code                             | yes     | `codemap_clones/tests/cases.json` (74 cases), and `sorts_all_short_texts`                                                                                                |
| `application/clone-index`                           | 16    | Copied code in the index                        | yes     | Runs against Rust with `index-in-rust.ts`, and `apps/codemap/tests/commands/copies.json`                                                                                 |
| `application/clone-recipe-sql`                      | 4     | The recipe `clones`                             | yes     | Both versions share the SQL. `apps/codemap/tests/commands/copies.json`                                                                                                   |
| `application/files-by-duplicated-tokens-recipe-sql` | 14    | The recipe of the files with most copies        | yes     | Both versions share the SQL. `apps/codemap/tests/commands/copies.json`. The random comparison goes                                                                       |
| `application/coverage-engine`                       | 28    | Reading coverage reports                        | yes     | `codemap_coverage/tests/cases.json` (32 cases)                                                                                                                           |
| `application/ingest-coverage-run`                   | 28    | Finding and storing them                        | yes     | `codemap_coverage/tests/cases.json`, and `apps/codemap/tests/commands/coverage.json`                                                                                     |
| `cli/cmd-ingest-coverage`                           | 9     | Options of `ingest-coverage`                    | yes     | `apps/codemap/tests/commands/options.json` and `coverage.json`                                                                                                           |
| `config`                                            | 48    | The settings, and errors in them                | yes     | `codemap_project/tests/configs.json` (89 cases). Files with code in them: `config-file.test.ts`, from outside                                                            |
| `application/config-text`                           | 23    | Reading a config without running it             | yes     | `reads_plain_values` and `does_not_guess_what_code_means` in `codemap_project`                                                                                           |
| `jsonc`                                             | 43    | JSON with comments, and changing it             | yes     | The same cases in `codemap_project/src/jsonc.rs`                                                                                                                         |
| `application/context-engine`                        | 32    | `context`                                       | yes     | `apps/codemap/tests/commands/context.json`, and `context.rs` for large projects. Compared by hand with 3 to 5,100 files. The checks of the tables of TypeScript go       |
| `cli/cmd-context`                                   | 19    | Options of `context`                            | yes     | `apps/codemap/tests/commands/context.json` and `options.json`                                                                                                            |
| `cli/cmd-cli-parity`                                | 10    | Options of `trace`, `explore`, `file`, `schema` | yes     | `apps/codemap/tests/commands/options.json`, `file.json`, `trace.json`                                                                                                    |
| `application/markdown-code`                         | 13    | Code in Markdown                                | yes     | The tests of `comment.rs` in `codemap_changes`                                                                                                                           |
| `application/query-recipes`                         | 30    | Recipes of codemap and of a project             | yes     | `apps/codemap/tests/commands/recipes.json`, and `reads_all_recipes_of_codemap`                                                                                           |
| `application/query-recipes.pre-bootstrap`           | 5     | Recipes before the project is known             | yes     | `apps/codemap/tests/commands/recipes.json`, with another state folder too                                                                                                |
| `application/recipe-params`                         | 17    | Parameters of recipes                           | yes     | `apps/codemap/tests/commands/recipes.json`                                                                                                                               |
| `application/recipe-query-plans`                    | 6     | Recipes use the indexes of the database         | yes     | Both versions share the SQL. **Move:** the test stays in Bun and takes the tables from `codemap_db/src/schema`                                                           |
| `application/recipe-recency`                        | 22    | Which recipes were used lately                  | yes     | `counts_runs_and_forgets_old_ones` in `codemap_recipes`. Compared by hand: switched off, and a folder that can't be written, where Rust still answers and 0.18.1 doesn't |
| `application/recipe-sql-compat`                     | 1     | Recipes on an older SQLite                      | gone    | Rust brings its own SQLite                                                                                                                                               |
| `application/recipes-loader`                        | 99    | Reading recipes and their front matter          | yes     | `apps/codemap/tests/commands/recipes.json` has all texts of these tests                                                                                                  |
| `application/search-engine`                         | 7     | `search` by name                                | yes     | `apps/codemap/tests/commands/show.json`. The SQL text goes                                                                                                               |
| `application/search-query-parser`                   | 9     | `kind:`, `in:` and others in a search           | yes     | The tests of `show/query.rs` in `codemap_search`, and `apps/codemap/tests/commands/show.json`                                                                            |
| `application/show-engine`                           | 23    | `show`                                          | yes     | `apps/codemap/tests/commands/show.json`. The plans of SQL go                                                                                                             |
| `application/show-search-mode`                      | 22    | `show` with a search                            | yes     | `apps/codemap/tests/commands/show.json` and `options.json`                                                                                                               |
| `application/text-search`                           | 33    | Searching text                                  | yes     | `apps/codemap/tests/commands/search.json`                                                                                                                                |
| `application/text-search-choice`                    | 12    | Which hits are shown                            | yes     | `apps/codemap/tests/commands/search.json`                                                                                                                                |
| `application/text-search-format`                    | 14    | How hits are printed                            | yes     | `apps/codemap/tests/commands/search.json`                                                                                                                                |
| `application/text-search-pattern`                   | 30    | Fixed texts and regular expressions             | yes     | `codemap_search/tests/cases/patterns.jsonl` (549 cases). Several texts in a line: `apps/codemap/tests/commands/search.json`                                              |
| `application/verify-engine`                         | 36    | `verify`: citations                             | yes     | `apps/codemap/tests/commands/verify.json` has all texts of these tests. Damaged surfaces: compared by hand, 80 of them                                                   |
| `css-process`                                       | 5     | Stylesheets that crash the reader               | yes     | `a_file_that_crashes_or_hangs_does_not_stop_the_others`                                                                                                                  |
| `parser`                                            | 148   | What the index knows about a file               | yes     | `codemap_js/tests/cases` has all sources of these tests                                                                                                                  |
| `parse-script`                                      | 17    | Files that can't be parsed                      | yes     | `survives_a_million_levels` and `a_long_file_is_not_a_deep_one`                                                                                                          |
| `script-parts`                                      | 21    | Scripts in Vue, Svelte, Astro and MDX           | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/behavioral`                             | 16    | `try`, decorators, scopes                       | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/body-hash`                              | 17    | Functions with equal bodies                     | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/clone-tokens`                           | 49    | The words that copied code is found by          | yes     | `codemap_js/tests/clone-tokens.json` (259 cases). 1,500 random ones: compared once                                                                                       |
| `extractors/complexity`                             | 8     | Cognitive complexity                            | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/components`                             | 3     | Components and hooks                            | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/jsx`                                    | 2     | JSX                                             | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/params`                                 | 4     | Parameters of functions                         | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/tests`                                  | 5     | Tests and suites                                | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/type-stringify`                         | 4     | Types as text                                   | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `extractors/value-types`                            | 3     | What a function returns                         | yes     | `codemap_js/tests/cases`, and `a_type_that_doubles_with_each_step_stays_short`                                                                                           |
| `markers`                                           | 14    | TODO and suppressions                           | yes     | `codemap_js/tests/cases`                                                                                                                                                 |
| `format-count`                                      | 7     | "1 file", "2 files"                             | yes     | `thousands_get_a_comma` in `codemap_impact`                                                                                                                              |
| `hash`                                              | 2     | Hashes of contents                              | yes     | `a_hash_is_written_as_in_node`                                                                                                                                           |
| `constants`                                         | 1     | Which language a file is in                     | yes     | `apps/codemap/tests/commands/languages.json`                                                                                                                             |
| `network`                                           | 1     | Nothing opens a connection without being asked  | yes     | `deny` in `rust/deny.toml`: no crate that opens a connection                                                                                                             |

## Gone

| File                             | Tests | Why                                                               |
| -------------------------------- | ----- | ----------------------------------------------------------------- |
| `application/parse-timeout`      | 4     | The time limit of a parser process. Rust reads in its own process |
| `application/query-recipes.dist` | 5     | Where `dist/` has the recipes. Rust has them in the program       |
| `extractors/offsets`             | 4     | Turning UTF-8 offsets of `oxc-parser` into JavaScript ones        |
| `parse-worker-core`              | 1     | Work for a parser process                                         |
| `worker-pool`                    | 13    | Parser processes                                                  |
| `packed-rows`                    | 4     | Rows that go from one process to another                          |
| `lazy-packages`                  | 5     | Which npm packages are loaded at the start                        |
| `cli/start-modules`              | 1     | Which modules are loaded at the start                             |
| `cli/compiled-code`              | 0     | The compile cache of Node                                         |
| `cli/bun-after-node`             | 0     | Bun after Node on one index: one program now                      |
| `package-scripts`                | 1     | The scripts that publish `dist/`                                  |
| `index-entry`                    | 1     | Starting `src/index.ts` through a link                            |
