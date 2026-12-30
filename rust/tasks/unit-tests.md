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

| File                               | Tests | What it tests                                          | In Rust | Where, or what is missing                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ----- | ------------------------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application/mcp-tool-allowlist`   | 6     | Which tools a server offers (`CODEMAP_MCP_TOOLS`)      | yes     | `a_person_chooses_the_tools` in `apps/codemap/tests/servers.rs`                                                                                                                                                                                                                                                                           |
| `application/mcp-tool-annotations` | 7     | What each tool says about reading and writing          | yes     | `tools.json`, the whole answer to `tools/list`, from `src/serve-cases.test.ts`. The two tests about versions of the MCP library are gone with it                                                                                                                                                                                          |
| `application/output-budget`        | 14    | How much source text an answer may carry               | yes     | `a_large_project_gets_less_code`, `only_the_first_code_is_cut` and `the_first_item_always_fits` in `codemap_impact`; case "context, and how much code an answer shows" in `apps/codemap/tests/tools.json`                                                                                                                                 |
| `application/resource-handlers`    | 10    | `codemap://` resources                                 | yes     | Case "coverage and the summary of a file" in `apps/codemap/tests/tools.json`, `lists_what_the_typescript_version_lists` in `codemap_serve`; schema and recipes in `application/mcp-server`, the views in `the_schema_and_the_recipes_come_from_the_program`. Broken JSON in `imports.specifiers` is gone: only codemap writes that column |
| `application/serve-bind-policy`    | 13    | Which addresses need a token                           | yes     | `a_host_that_others_reach_needs_a_token` in `codemap_serve`                                                                                                                                                                                                                                                                               |
| `application/session-lifecycle`    | 7     | A server ends with its client                          | yes     | `the_index_run_ends_when_the_client_leaves`, `a_server_ends_when_nobody_reads_its_answers` and `a_server_ends_when_its_client_is_killed` in `apps/codemap/tests/servers.rs`. The 4 tests about the start of a shared watcher are gone: it starts and ends with the server                                                                 |
| `application/tool-handlers`        | 59    | Arguments and answers of each tool                     | yes     | `src/tool-cases.test.ts` with `apps/codemap/tests/tools.json`: formats, baselines, parameters, `apply`, coverage, context. The rest in `application/mcp-server` and `application/http-server`. A partial index: `a_part_of_the_project_does_not_answer_for_all` in `codemap_index` and `a_question_about_a_name_reads_only_its_files`     |
| `application/watch-policy`         | 6     | When a server follows the files                        | yes     | `knows_the_drives_of_windows` in `apps/codemap/src/servers`, `nobody_watches_when_it_is_turned_off` in `apps/codemap/tests/watch.rs`. No test makes the system look like WSL                                                                                                                                                              |
| `application/watcher`              | 36    | Which changed files count, and when it runs            | yes     | `codemap_watch` (14 tests about which files ring and when), `apps/codemap/tests/watch.rs` (9). Gone: a last run at the end, because the next command does it; the 4 tests about how far a watcher can be trusted, because every question looks at the files itself                                                                        |
| `application/outer-files`          | 7     | Files outside of the project that the index depends on | partly  | `cli/cmd-outside-files` checks that the next question notices them. Nobody follows them while nobody asks: README of `codemap_watch`, "Not here"                                                                                                                                                                                          |
| `application/index-lock`           | 10    | One writer at a time                                   | yes     | Tests of `lock.rs` in `codemap_index`; `a_file_that_cannot_be_read_stops_nobody` for `errors.log`, `writes_nothing_and_sees_the_files_as_they_are` for `--ephemeral`                                                                                                                                                                      |
| `application/index-freshness`      | 14    | What an answer says about an index that is behind      | yes     | Case "an index that is behind" in `apps/codemap/tests/tools.json`, `apps/codemap/tests/commands/context.json` for other commits and a changed history, `health_says_that_an_update_is_due` for a waiting update. Gone: the same warning in the log of a server that starts, because each answer has it                                    |
| `application/query-freshness`      | 2     | A lookup that waits for an update                      | yes     | Case "query, its formats and baselines" (a commit counts at once) and `a_question_does_not_get_the_error_of_another_one`                                                                                                                                                                                                                  |
| `cli/cmd-mcp`                      | 9     | Options of `codemap mcp`                               | yes     | `reads_the_options_of_a_server` and `says_what_an_option_needs` in `apps/codemap/src/servers`, `nobody_watches_when_it_is_turned_off`                                                                                                                                                                                                     |
| `cli/cmd-serve`                    | 25    | Options of `codemap serve`                             | yes     | As `cli/cmd-mcp`, and `a_host_that_others_reach_needs_a_token` in `codemap_serve`                                                                                                                                                                                                                                                         |
| `cli/cmd-watch`                    | 14    | Options of `codemap watch`                             | yes     | `reads_the_options_of_watch` in `apps/codemap/src/servers`, `nobody_watches_when_it_is_turned_off`                                                                                                                                                                                                                                        |
| `codemap-invocation`               | 25    | How `agents install` writes the command                | yes     | 4 tests of `invocation.rs` in `codemap_agents`. The version pin and `version` are only for the GitHub Action, which has its own script: `scripts/detect-pm.test.mjs` stays                                                                                                                                                                |
| `end-with-parent`                  | 1     | A process ends after its parent was killed             | yes     | `the_index_run_ends_when_the_server_is_killed` in `apps/codemap/tests/servers.rs`                                                                                                                                                                                                                                                         |
| `process-alive`                    | 2     | Whether the owner of a lock still runs                 | yes     | `knows_which_programs_run` in `codemap_index`                                                                                                                                                                                                                                                                                             |
| `sqlite-busy`                      | 5     | A second try while another program writes              | yes     | SQLite waits itself: `a_run_waits_while_another_program_writes_for_a_moment` in `apps/codemap/tests/runs.rs`, `a_locked_index_says_so` in `codemap_index`. How often and how long the TypeScript code tries is gone                                                                                                                       |

## python

| File                                  | Tests | What it tests                                      | In Rust | Where, or what is missing                                                                                                                                                                                                   |
| ------------------------------------- | ----- | -------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application/affected-engine`         | 11    | `affected`: paths from Git, tests to run           | yes     | `apps/codemap/tests/commands/affected.json`, `cmd-affected`, `cmd-affected-summary`; the name of the field in errors of a server: `http-server`                                                                             |
| `application/bindings-engine`         | 9     | Which declaration a name means                     | yes     | `codemap_names/tests/cases/bindings-engine-*` has the input of each test. Two of them also count SQL statements, which only concerns the TypeScript code                                                                    |
| `application/call-resolver`           | 10    | Which function a call reaches                      | yes     | `codemap_names/tests/cases/call-resolver-*`, one for each test                                                                                                                                                              |
| `application/constructor-param-scope` | 14    | Parameters of a constructor                        | yes     | 4 tests: runs against Rust with `index-in-rust.ts`; at the switch it starts the program instead. The other 10: `codemap_names/tests/cases/constructor-param-scope-*`, and all their sources are in `codemap_js/tests/cases` |
| `application/enclosing-symbols`       | 31    | Which function a hit is in                         | yes     | `apps/codemap/tests/commands/around-a-hit.json`, with and without an index; while another program writes: `codemap_search/tests/one_state.rs`                                                                               |
| `application/graph-edges`             | 43    | `import()`, `require`, barrels, namespaces         | yes     | runs against Rust with `index-in-rust.ts`; at the switch it starts the program instead                                                                                                                                      |
| `application/heritage-resolver`       | 52    | `extends` and `implements` across files            | yes     | `codemap_names/tests/cases/heritage-resolver-*`; what an update links again (3 tests): `codemap_index/tests/updates`. Gone: 3 tests about the SQL of the TypeScript code                                                    |
| `application/impact-engine`           | 43    | `impact`: callers, cycles, limits                  | yes     | `apps/codemap/tests/commands/impact.json`, `cmd-impact-answer`; while another program writes: `codemap_impact/tests/one_state.rs`                                                                                           |
| `application/impact-text`             | 4     | `impact` as text: one and many                     | yes     | `apps/codemap/tests/commands/impact.json`                                                                                                                                                                                   |
| `application/line-code`               | 4     | The line of source beside a caller                 | yes     | `apps/codemap/tests/commands/impact.json`                                                                                                                                                                                   |
| `application/namespace-incremental`   | 24    | Namespaces after an update                         | yes     | runs against Rust with `index-in-rust.ts`; at the switch it starts the program instead                                                                                                                                      |
| `application/object-function-calls`   | 107   | Functions in const objects                         | yes     | runs against Rust with `index-in-rust.ts`; at the switch it starts the program instead                                                                                                                                      |
| `application/test-globals`            | 2     | `describe` and `it` that come from the test runner | yes     | `codemap_names/tests/cases/own-test-names.json`, `cmd-test-globals`                                                                                                                                                         |
| `application/trace-engine`            | 17    | `trace` and `explore`                              | yes     | `apps/codemap/tests/commands/explore.json` has `trace` too, `cmd-explore-callers`; shorter answers in large projects: `codemap_impact/tests/size_of_answers.rs`                                                             |
| `application/type-and-value`          | 28    | A name that is a type and a value                  | yes     | runs against Rust with `index-in-rust.ts`; at the switch it starts the program instead                                                                                                                                      |
| `cli/cmd-impact`                      | 16    | Options of `impact`                                | yes     | `apps/codemap/tests/commands/impact.json`; the defaults show in its answers                                                                                                                                                 |
| `cli/cmd-impact-never-complete`       | 2     | `impact` says when its list isn't complete         | yes     | `codemap_impact/tests/never_complete.rs`, with the same 1,130 cases                                                                                                                                                         |
| `cli/rename-alias`                    | 28    | Options of `rename`                                | yes     | `apps/codemap/tests/commands/rename.json`                                                                                                                                                                                   |
| `extractors/heritage`                 | 7     | `extends` and `implements` in one file             | yes     | `codemap_js/tests/cases/tests.jsonl`                                                                                                                                                                                        |
| `extractors/references`               | 45    | Where names are used                               | yes     | `codemap_js/tests/cases/tests.jsonl`                                                                                                                                                                                        |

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

| File                                                | Tests | What it tests                                   | In Rust | Where, or what is missing |
| --------------------------------------------------- | ----- | ----------------------------------------------- | ------- | ------------------------- |
| `adapters/builtin`                                  | 6     | Which reader takes a file                       | open    |                           |
| `application/clone-detection`                       | 14    | Finding copied code                             | open    |                           |
| `application/clone-index`                           | 16    | Copied code in the index                        | open    |                           |
| `application/clone-recipe-sql`                      | 4     | The recipe `clones`                             | open    |                           |
| `application/files-by-duplicated-tokens-recipe-sql` | 14    | The recipe of the files with most copies        | open    |                           |
| `application/coverage-engine`                       | 28    | Reading coverage reports                        | open    |                           |
| `application/ingest-coverage-run`                   | 28    | Finding and storing them                        | open    |                           |
| `cli/cmd-ingest-coverage`                           | 9     | Options of `ingest-coverage`                    | open    |                           |
| `config`                                            | 48    | The settings, and errors in them                | open    |                           |
| `application/config-text`                           | 23    | Reading a config without running it             | open    |                           |
| `jsonc`                                             | 43    | JSON with comments, and changing it             | open    |                           |
| `application/context-engine`                        | 32    | `context`                                       | open    |                           |
| `cli/cmd-context`                                   | 19    | Options of `context`                            | open    |                           |
| `cli/cmd-cli-parity`                                | 10    | Options of `trace`, `explore`, `file`, `schema` | open    |                           |
| `application/markdown-code`                         | 13    | Code in Markdown                                | open    |                           |
| `application/query-recipes`                         | 30    | Recipes of codemap and of a project             | open    |                           |
| `application/query-recipes.pre-bootstrap`           | 5     | Recipes before the project is known             | open    |                           |
| `application/recipe-params`                         | 17    | Parameters of recipes                           | open    |                           |
| `application/recipe-query-plans`                    | 6     | Recipes use the indexes of the database         | open    |                           |
| `application/recipe-recency`                        | 22    | Which recipes were used lately                  | open    |                           |
| `application/recipe-sql-compat`                     | 1     | Recipes on an older SQLite                      | open    |                           |
| `application/recipes-loader`                        | 99    | Reading recipes and their front matter          | open    |                           |
| `application/search-engine`                         | 7     | `search` by name                                | open    |                           |
| `application/search-query-parser`                   | 9     | `kind:`, `in:` and others in a search           | open    |                           |
| `application/show-engine`                           | 23    | `show`                                          | open    |                           |
| `application/show-search-mode`                      | 22    | `show` with a search                            | open    |                           |
| `application/text-search`                           | 33    | Searching text                                  | open    |                           |
| `application/text-search-choice`                    | 12    | Which hits are shown                            | open    |                           |
| `application/text-search-format`                    | 14    | How hits are printed                            | open    |                           |
| `application/text-search-pattern`                   | 30    | Fixed texts and regular expressions             | open    |                           |
| `application/verify-engine`                         | 36    | `verify`: citations                             | open    |                           |
| `css-process`                                       | 5     | Stylesheets that crash the reader               | open    |                           |
| `parser`                                            | 148   | What the index knows about a file               | open    |                           |
| `parse-script`                                      | 17    | Files that can't be parsed                      | open    |                           |
| `script-parts`                                      | 21    | Scripts in Vue, Svelte, Astro and MDX           | open    |                           |
| `extractors/behavioral`                             | 16    | `try`, decorators, scopes                       | open    |                           |
| `extractors/body-hash`                              | 17    | Functions with equal bodies                     | open    |                           |
| `extractors/clone-tokens`                           | 49    | The words that copied code is found by          | open    |                           |
| `extractors/complexity`                             | 8     | Cognitive complexity                            | open    |                           |
| `extractors/components`                             | 3     | Components and hooks                            | open    |                           |
| `extractors/jsx`                                    | 2     | JSX                                             | open    |                           |
| `extractors/params`                                 | 4     | Parameters of functions                         | open    |                           |
| `extractors/tests`                                  | 5     | Tests and suites                                | open    |                           |
| `extractors/type-stringify`                         | 4     | Types as text                                   | open    |                           |
| `extractors/value-types`                            | 3     | What a function returns                         | open    |                           |
| `markers`                                           | 14    | TODO and suppressions                           | open    |                           |
| `format-count`                                      | 7     | "1 file", "2 files"                             | open    |                           |
| `hash`                                              | 2     | Hashes of contents                              | open    |                           |
| `constants`                                         | 1     | Which language a file is in                     | open    |                           |
| `network`                                           | 1     | Nothing opens a connection without being asked  | open    |                           |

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
