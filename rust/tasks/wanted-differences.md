# Tests that fail and may

Tests of the TypeScript version that fail with the Rust program, although nothing is left to do for them. `bun rust/tasks/count-outside.ts` leaves them out, so its number says what is really open. It also names entries that pass by now. Those have to go.

An entry is the full name of the test, a colon and the reason. Nobody adds one alone: that another answer is better is decided first, and stands in the README of the crate with an example.

## The other answer is better

**`affected` without an index** is behind half of them. It reads the imports of all files into memory and makes no index. So it reports `Auto-indexed (imports)` and full coverage, and leaves no partial index for a later question. A server makes the whole index instead, as for its other questions, because more of them follow.

**The texts of the tools and of the start** are written in Rust now, shorter and with a sentence for each argument. `src/serve-cases.test.ts` compares everything else about the tools.

### src/application/base-files.test.ts

- a comparison in a sandbox > goes on without the files, and names them each time: `changes` reads none of these files, so it writes none and leaves nothing out. `gate` reads them and still names them. Only macOS runs this test, so on Linux the entry seems to be gone.
- a comparison in a sandbox > has each file as soon as that one can be written: The same.

### src/application/change-facts.test.ts

- lost its last use > says what can still use it: a package entry, a framework, and what isn't read: Vue files are read with their templates. `View.vue` imports no `inVue`, so the word in its template is another name, and the file isn't a possible use.

### src/application/git-tree.test.ts

- codemap query > asks Git for the status beside its other work: The second command knows from the first one that nothing has changed, so it asks Git for nothing. `commands_in_a_row.rs` checks when it has to ask again.
- codemap query > with nothing special, checks once and stays quiet: The same.
- codemap query > with a hint, checks once and stays quiet: The same.
- codemap query > with a line-ending warning, checks once and stays quiet: The same.
- codemap query > with an fsmonitor error, checks once and stays quiet: The same.
- codemap query > with an option Git doesn't know, checks once and stays quiet: The same.
- codemap query > with a folder Git can't open, checks once and stays quiet: The same.

### src/application/circular-imports.test.ts

- circular-imports > lists a file with its strongest cycle: `d.ts` only uses its import of `c.ts` in `typeof` in a type. TypeScript writes no such import, so the way has `d.ts -type-> c.ts`.

### src/application/unreached-by-pattern.test.ts

- a joined path > a folder that is only read: `join(__dirname, "parts")` names the folder, so something may load the files there. `src/parts/one.ts` is `possibly` used, with that place as `seen_at`, and no longer `no`.
- a joined path > over an object of constants: The same for `src/setups/a/other.mjs`.

### src/application/dead-code-recipes.test.ts

- imports of own packages that lead nowhere > unimported-exports says that its list is unsafe: The entry of `@acme/lib` is `./dist/bundle.js`, and no source belongs to it. Others may use everything the package has, so both exports are `unknown` and the list has no row. The warning still comes.
- imports of own packages that lead nowhere > exported-functions-without-callers says that its list is unsafe: The same.

### src/application/entry-files.test.ts

- the folders of Nitro > are those in server/ of the app that has Nitro: Nitro also loads `api/`, `routes/`, `middleware/`, `plugins/` and `tasks/` at the top of an app, so `apps/three/plugins/log.ts` is in use.
- the setting > names the patterns that match no file: The message also says `Did you mean `app/**`?` for `./app/**`.

### src/application/gate-fresh.test.ts

- gate transports refresh like query > MCP gate returns an error and no verdict when the refresh fails: A damaged index in codemap's own place is replaced by a new one, and the gate answers. With `databasePath`, or with automatic indexing off, it is still refused.

### src/application/http-server.test.ts

- http-server — health + tools catalog > GET /tools returns the catalog with annotation hints: There is a new tool, `move`.
- http-server — POST /tool/{other tools} > affected on an unindexed repo answers from a scoped index: `affected` on a server makes a whole index, so the summary says `full`.
- http-server — POST /tool/{other tools} > affected summary header carries an anchor count, not every anchor path: `affected` on a server makes a whole index, so the summary says `full`.
- http-server — POST /tool/{other tools} > affected selects a declared testReads test over HTTP: `affected` on a server makes a whole index, so the summary says `full`.
- http-server — POST /tool/{other tools} > affected headers stay small after many scoped calls accumulate anchors: `affected` on a server makes a whole index, so no list of files grows that a header would have to cut.

### src/application/importable-steps.test.ts

- a function that a tool imports by itself > may have more uses: useName: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`. The sentence about Nuxt follows behind it.
- a function that a tool imports by itself > may have more uses: useTime: The same.
- a function that a tool imports by itself > isn't one that is in a package without one: The same, without a sentence about Nuxt.

### src/application/import-only-files.test.ts

- an import in a component file > counts as a use of what it names: Vue files are read with their templates, so an import that nothing uses is an unused import, and its function has no caller, as in any other file.
- an import in a component file > is a use in `codemap changes`: The same. A use counts where the name is used, not where it is imported.
- commands that edit code > rename names the lines in a component file and leaves them: `rename` changes the name in the script and the template of `A.vue`. It still only names the line in `b.astro`.
- commands that edit code > migrate-deprecated names the lines in a component file and leaves them: The same for `migrate-deprecated`.

### src/application/index-guard.test.ts

- MCP transports > answers MCP affected from a scoped index on an unindexed repo: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > answers two concurrent MCP affected calls with the same rows and partial coverage: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > answers MCP affected from a covering partial index when automatic indexing is off: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > answers MCP affected for a deleted file that is still imported: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > selects a declared testReads test over MCP affected: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > answers MCP affected from changed_since on an unindexed repo: `affected` makes no index. It reads the imports of all files, so the summary says `full`, and there is no partial index.
- MCP transports > refuses MCP show on a partial index with automatic indexing off: The partial index has every file with this name, so `show` answers from it, as recipes do.
- MCP transports > refuses MCP affected on a damaged index, also with an empty path list: A damaged index in codemap's own place is replaced by a new one, and the question is answered. With `databasePath`, or with automatic indexing off, it is still refused.
- CLI transports > refuses `codemap show` on a partial index with automatic indexing off: The partial index has every file with this name, so `show` answers from it, as recipes do.
- CLI transports > answers `codemap affected --stdin` and refuses it with automatic indexing off: `affected` makes no index, so the refusal says that there is no index, not that it is partial.

### src/application/mcp-server.test.ts

- MCP server — unknown arguments > refuses one on every tool and names the arguments that the tool has: There is a new tool, `move`.
- MCP server — tool allowlist > registers ToolAnnotations on every default tool: There is a new tool, `move`.
- MCP server — show > show with query and source returns the source of the matches: The file has changed since the index and has no such symbol. Rust says so, and TypeScript shows what stands in its old lines.
- MCP server — show > show with source flags stale: true when on-disk content drifts from indexed hash: The test puts `A` into the index as a function, and the file has a constant `A`. So Rust finds no function `A`, and says so instead of showing the line.
- MCP server — initialize instructions > names only tools, recipes and resources that exist in the start text: The text is another one, and also names arguments of the tools. `the_texts_for_agents_name_only_what_there_is` in `codemap_serve` checks the names.
- MCP server — initialize instructions > promises row_limit only for recipes that take it: The text is another one, without this sentence.

### src/application/missing-data.test.ts

- features that are on > { recipe: "unimported-exports", params: { path_prefix: "none/" } } is empty without a message, and its gate passes: A path that leads nowhere looks at no code, so the gate fails and names it. `rust/apps/codemap/tests/wrong_paths.rs` holds the new answer.

### src/application/module-object-uses.test.ts

- names that only a type, a test or a path with a variable takes > codemap changes says that a type lost its last use: A type in `import()` counts as an import, so the file has lost its last import, too, and has a row of its own.
- a module object through two barrels > export * behind export * as: impact names the uses: The call behind `export * as` leads to its function now, so it is a caller and no longer a possible one.
- a module object through two barrels > export { ns } from behind export * as: impact names the uses: The same.
- the message about modules that are handed on > counts the exports that nothing takes by name: `query` says how many rows are left out and why, for every reason and in one form (`@codemap/left-out`). `include_uncertain=1` lists the rows, and `seen_at` names each place. `rust/apps/codemap/tests/how_sure.rs` holds the new answer.
- the message about modules that are handed on > asks for the same rows as the list: The same.
- the message about modules that are handed on > names the exports of one file, however many they are: The same.
- the message about modules that are handed on > counts each export once, at its first place: The same.
- the message about modules that are handed on > counts only functions without a call for the list of functions: The same.
- what counts as a use of a module object > a component file: Vue files are read with their templates, so `<x.a />` is a use of `a` alone. `b` and `T` are in the list, as they are for a `.tsx` file.

### src/application/object-function-calls.test.ts

- a call of a function in a const object > may be one: a second const in a block: A block has a scope of its own, so `api.save()` outside of it certainly means the first `api`.

### src/application/text-search-servers.test.ts

- startMcp > runs at most two searches at a time: A search needs no program of its own, so there may be more than two at a time.
- startHttp > runs at most two searches at a time: A search needs no program of its own, so there may be more than two at a time.

### src/cli/cmd-affected-package-fallback.test.ts

- codemap affected with an `exports` map > uses the source folder of a subpath: Without a build, `"lib"` leads to the source that its own condition names, `src/v3/index.ts`. So a change in `src/v4` doesn't reach the test that imports only `"lib"`.
- codemap affected agrees with a full index > on imports without the extension of the file: `import "../src/theme"` doesn't lead to `theme.css`, because no tool tries that ending by default. The other three endings of the test are found.
- codemap affected with an `exports` map > uses the source folder of a subpath: The same two tests. One comes later in the list now, because Rust knows an import that leads there directly.
- codemap affected with an `exports` map > answers from a partial index that must not change: `affected` makes no index, so there is no partial index to answer from.

### src/cli/cmd-affected-summary.test.ts

- affected --with-summary on a scoped index > reports how much of the repo it covers: `affected` makes no index, so the summary says `full`.
- affected --with-summary on a scoped index > doesn't trust a frozen index that stops at the cap: `affected` makes no index. With `--no-auto-index` it refuses, as expected, but says that there is no index, not that `codemap --full` completes it.

### src/cli/cmd-affected.test.ts

- codemap affected — own-package name imports > finds the test when a custom condition hides the source entry: The same test, without `package_fallback`. Rust follows every condition of `exports`, so it knows the file and not only the package.
- codemap affected — test_glob_only > counts the newer suffixes only with test_glob_only on: `a.test.mjs` is a test by its name alone, as `a.test.ts` is. Without that, `affected` says that no test file imports a change, although one does.
- codemap affected — unindexed repo (scoped indexing) > answers from a scoped index and reports partial coverage: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — --no-auto-index > refuses a partial index that does not cover the plan, without extending it: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — unindexed repo (scoped indexing) > runs affected from a scoped index: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — unindexed repo (scoped indexing) > finds a test that loads the file with importActual, requireActual or in a mock: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — deleted file still imported > finds the importer test after deletion with no index yet: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — own-package name imports > stays scoped and agrees with the full run, also on a second call: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — testReads > selects it without any index, and for an unindexed changed file: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — partial index coverage > extends the partial index for a second anchor: `affected` makes no index, so it reports none, or full coverage.
- codemap affected — partial index coverage > refuses a second anchor the partial index does not cover: `affected` makes no index, so it reports none, or full coverage.

### src/cli/cmd-ambient-functions.test.ts

- module-level declare function > keeps a declare global function apart from a file-local namespace: The file has a `namespace f` of its own, so `f.m()` leads to its `m`. TypeScript finds two things named `f` and gives no answer.

### src/cli/cmd-cli-parity-e2e.test.ts

- CLI parity e2e — fixtures/minimal > file not indexed uses MCP-aligned error text: On the command line, the message names the path and what may be meant, and no address of a server.
- CLI parity e2e — partial index guard > file refuses a partial index with automatic indexing off: The test makes its partial index with `affected`, which makes none here. So the refusal says that there is no index.

### src/cli/cmd-css-crash.test.ts

- a stylesheet that stops the CSS parser (bun source) > is reported while the rest of one batch is indexed: `minify.css` stops the CSS parser of the TypeScript version, but not this one, so the file is indexed. `nesting.css` is reported, as expected.
- a stylesheet that stops the CSS parser (bun source) > is reported while the rest of several batches is indexed: `minify.css` stops the CSS parser of the TypeScript version, but not this one, so the file is indexed. `nesting.css` is reported, as expected.
- a stylesheet that stops the CSS parser (bun source) > is reported by a --files run: `minify.css` stops the CSS parser of the TypeScript version, but not this one, so the file is indexed. `nesting.css` is reported, as expected.
- a stylesheet that stops the CSS parser (bun source) > does not stop a running server: `minify.css` stops the CSS parser of the TypeScript version, but not this one, so the file is indexed. `nesting.css` is reported, as expected.

### src/cli/cmd-fresh-lookups.test.ts

- lookups after files changed > say what to do when codemap can't write to its folder: The index is up to date, so it answers although nobody can write to the folder. If the index is out of date, it says what the test expects.

### src/cli/cmd-gate-fresh.test.ts

- codemap gate refreshes the index like query > exits 1 with the reason when the refresh fails: The test damages the index. codemap makes a new one, so the refresh works. `a_gate_fails_when_the_index_cannot_follow_the_files` in `apps/codemap/tests/current.rs` holds a refresh that fails.

### src/cli/cmd-gate-limits.test.ts

- reads the state directory of the base when the change turns it into a link: Git tracks this link, so the repository would decide which folder codemap writes to. `gate` refuses it, wherever it leads, and exits with 1.

### src/cli/cmd-gate-messages.test.ts

- has the messages of query for every bundled recipe: The patterns of the boundary in the test match no file, so the gate can't run. The same words stand in `error` instead of `warnings`.

### src/cli/cmd-impact-by-name.test.ts

- a function under a local name that comes from an object > is a place to look at when several functions have the name: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`.

### src/cli/cmd-declaration-imports.test.ts

- an import that only a declaration file answers > lets affected find the test, also without an index: The test needs only the types of the change, so it can't fail because of it. The answer says so, and `--with-types` lists it.

### src/cli/cmd-impact-keys.test.ts

- a call through a constant > leads to the function, also with the constant of another file: A block has a scope of its own. The `OTHER` in the `if` ends there, so `bell[OTHER]()` below certainly calls `ring`.
- a call through a constant > is a place to look at on an object of unknown class: The same, so this call is no longer a place to look at.
- a call through a key that is written out > may have a dot, and then is no other member: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`.

### src/cli/cmd-impact-open-ends.test.ts

- impact says in another word what it could not check > counts a method that a pattern takes, also under a new name: The answer also has the `places` of these uses, so nobody has to search for them.
- impact says that nothing is left out > for an object that only a call gets, not what it returns: `create({ skip() {} })` hands the function over, and `create` may call it. So the answer names the object.
- impact says that nothing is left out > for an object of which only another part is used: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`.
- impact says in another word what it could not check > doesn't call the list of unlock complete: `toLock` hands on an object with `unlock`. The answer names that line, too.
- impact says in another word what it could not check > counts a common name once, with the functions that have it: The answer also says that `common.ts` has `First.run` and `Second.run`, that it covers both, and how to ask for one of them.
- impact says in another word what it could not check > doesn't call the list of run complete: The same.
- impact says in another word what it could not check > names the component files that import it, or the class that has it: Vue files are read with their templates, so `shown()` in `A.vue` is a caller, and the file is no longer one whose calls aren't known. For `b.svelte` the answer is as before.

### src/cli/cmd-impact-possible-calls.test.ts

- impact: calls that may lead to a function of the walk > comes first in the terminal and over MCP: One more place counts: another call in a function that is in the list already.
- impact: calls that may lead to a function of the walk > names no place whose caller is in the list already: The function in the list has a second call, which may lead to the target as well. Only a place that is listed itself is left out.
- impact: calls that may lead to a function of the walk > names the places in files that import the class or its file, for each step: The same. Such places come last.

### src/cli/cmd-impact-unnamed-interface.test.ts

- a call of an interface isn't named > when the class names the interface, also with these callers left out: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`.
- a call of an interface isn't named > when the class lacks a member of the interface: The same.
- a call of an interface isn't named > when no file brings the class and the interface together: The same.

### src/cli/cmd-impact-via-base.test.ts

- a base member that many classes implement > is followed up to five classes, without test doubles: Nothing in the project imports the file, so what loads it may call the function. The README of `codemap_impact` has the rule. The answer names the file in `outside_callers`.
- a method that may stand in for a base member codemap can't name > isn't tied to a class that nothing extends: The same.
- skip_via_base > says nothing when no caller is left out: The same.

### src/cli/cmd-index-files.test.ts

- codemap --files > says that a file named like a folder can't be read: It says `not a directory` instead of `ENOTDIR`.

### src/cli/cmd-index-performance.test.ts

- CLI --performance report of a full rebuild > assigns the whole run to phases, each with its peak memory: The test wants every phase to need more than 20 MB. Here one needs 13 MB.

### src/cli/cmd-rename.test.ts

- files that rename does not read > lists the lines with the name in comp.vue: `rename` writes the new name into the script and the template of a `.vue` file, so it has no lines to list. In this test the lines stand outside of both, where they are text, and the file stays as it is.
- a file that only `export {}` makes a module > keeps its private names out of the unread files: `fn()` in `comp.vue` calls a name that nobody declares. `rename` changes only the function in `lib.ts` and names that line, so that somebody looks at it, as it does for the same call in a `.ts` file.

### src/cli/cmd-search.test.ts

- a regular expression that takes too long for a file is stopped there and says so: The expression doesn't take too long here. The answer is there in a few milliseconds.
- a regular expression that takes too long for three files is an error: The expression doesn't take too long here. The answer is there in a few milliseconds.

### src/cli/cmd-show.test.ts

- show --source > says that the code may be wrong when automatic indexing is off: The file has changed since the index and has no such function any more. Rust says so, and TypeScript shows what stands in its old lines.

### src/cli/cmd-untied-uses.test.ts

- find-symbol-references > is never empty without a sentence: For the folder `lib/`, which isn't there, the sentence says so instead of naming the uses elsewhere.

### src/cli/version-pin.test.ts

- codemap version pin > network errors show the cause and proxy guidance with the cache path: `curl` or `wget` loads the archive and knows the proxy by itself, so there is nothing to explain about it.
- codemap version pin > timeouts get the proxy guidance too: `curl` or `wget` loads the archive and knows the proxy by itself, so there is nothing to explain about it.

### src/worker-pool.dist.test.ts

- a write that fails while the workers parse ahead > ends bun with the error of the write: At a limit for the size of a file (`ulimit -f`), the system ends the program, as it does with most programs. The old index stays whole.
- a file that is nested too deeply > is named, and bun indexes the other 1: Code with 20,000 open brackets is read here, not given up.
- a file that is nested too deeply > is named, and bun indexes the other 50: Code with 20,000 open brackets is read here, not given up.

### src/application/clone-index.test.ts

- clone detection is opt-in > recomputes clone groups after a minTokens change even when scoped/idle runs intervened (round 2 item 1): After a changed setting, `--files` makes a whole new index too, so no file keeps what the old setting gave.

### src/application/server-start.test.ts

- codemap mcp while the first index run is going on > answers initialize, the tool list and plain resources, then the waiting call: There is a new tool, `move`.

### src/cli/cmd-recipes.test.ts

- codemap recipes > returns every recipe as its MCP resource has it: There is a new recipe, `remove-export-keyword`, which the TypeScript version doesn't have.

### src/cli/cmd-rename-report.test.ts

- codemap rename refuses > a constructor property: `constructor(private size)` belongs to its class alone, so `rename` finds every use and takes it, as it takes other private members.
- codemap rename lists what it leaves alone > only what an unbuilt package entry can hold: `"own"` leads to `a.ts`, which the condition `source` names, so the use in `use.ts` is renamed and no longer only named.

### src/application/boundary-rules.test.ts

- boundary_rules — schema + reconciler > rule-violations recipe matches the resolved target of an import via GLOB: The line is `line_start` now, as in every other recipe.

### src/cli/cmd-call-sites.test.ts

- every call has its own row > reports each banned call, except on an ignored line: The line is `line_start` now, as in every other recipe.

### src/cli/cmd-import-rules.test.ts

- import and call rules in one recipe > answers all kinds of rules, or one: The line is `line_start` now, as in every other recipe.
- import and call rules in one recipe > lets a param win over the one of the outcome command: The line is `line_start` now, as in every other recipe.
- import and call rules in one recipe > reports a boundary at the line of each import, also of lazy ones: The line is `line_start` now, as in every other recipe.

## Looks into the TypeScript process

These can't reach the Rust program. Each entry names the Rust test for the same behaviour.

### src/cli/cmd-apply.test.ts

- codemap apply <recipe-id> — CLI integration > a file that somebody saves while apply writes the others > apply names the written files and the one it left alone: It puts code into the TypeScript process that changes a file between two writes. Rust then leaves all files as they were: `a_file_that_changed_keeps_all_files_as_they_were` and `what_was_replaced_already_is_changed_back` in `codemap_edits`.
- codemap apply <recipe-id> — CLI integration > a file that somebody saves while apply writes the others > rename names them too: The same.
- codemap apply <recipe-id> — CLI integration > a file that somebody saves while apply writes the others > --until-empty names the files of all passes and the pass that stopped: The same.

### src/cli/cmd-cli-parity-e2e.test.ts

- CLI parity e2e — fixtures/minimal > schema returns the same JSON as codemap://schema: Compares the command with the TypeScript process. The Rust program lists the table `uncertain_uses` too, which only it fills.

### src/application/http-server.test.ts

- http-server — managed watch session > starts one watcher on the first tool call, not on /health, and keeps it: It counts the watchers of the TypeScript code. The Rust server watches from its start, and `/health` starts nothing. `a_server_says_what_its_watcher_does` in `apps/codemap/tests/watch.rs` checks that an index follows its files while nobody asks. No test counts the watchers.
- http-server — while the watcher gets ready > answers the first lookup from the watcher's first look, and checks for every later one: It counts how often the TypeScript code looks at the files. The Rust server looks for every question, also for the first. `a_question_goes_by_the_settings_of_now` and `watch.rs` in `apps/codemap/tests` check the right answer after an edit.

### src/application/rule-packs.test.ts

- rule packs — index wiring > repairs an index missing the rule tables on an incremental run: It deletes tables of a current index. No version of codemap does that, so no Rust test counts it.

### src/application/run-index.test.ts

- runCodemapIndex > rebuilds an on-disk older v41 index via --full: It puts today's indexes over a table of that time with the TypeScript code, and fails there, before codemap is asked. `way_back.rs` begins with a real index of 0.18.1.
- runCodemapIndex > rebuilds an on-disk older v41 index via --files: The same.
- runCodemapIndex > after a run > keeps no answer about own packages (failed: true): It lets a run fail with settings that the config doesn't allow. `a_row_that_the_schema_refuses_ends_the_run_and_keeps_the_index` in `apps/codemap/tests/runs.rs` checks a failed run.
- runCodemapIndex > after a run > that failed, Git no longer reads the history: The same settings. Rust refuses them before Git starts.
- runCodemapIndex > a reconcile failure does not mask the error that ended the run: It replaces two functions of the TypeScript code. No Rust test counts it.
- runCodemapIndex > the rules of the config survive a full rebuild and a failed run: The first half passes. Then it replaces the parser with one that fails. `a_row_that_the_schema_refuses_ends_the_run_and_keeps_the_index` in `apps/codemap/tests/runs.rs` checks that a failed run changes nothing.
- runCodemapIndex > rebuilds an older v41 index once and keeps explicit file targets: It counts SQL statements. `an_index_of_an_older_version_is_made_again` in `apps/codemap/tests/runs.rs` checks the new index.
- runCodemapIndex > incremental git repo > files mode prints the requested performance breakdown: `--files` and `--performance` can't stand together in a command, in both versions.
- runCodemapIndex > incremental git repo > reverse scope refresh updates cached importer hits and misses after retargeting: It looks into a cache of the TypeScript code. `files_are_edited_and_deleted_at_random` in `codemap_index` compares updates with new indexes.

### src/application/text-search-servers.test.ts

- startMcp > stops the work of a cancelled call: It looks for a process with the name of the TypeScript search. `a_cancelled_call_ends_and_gets_no_answer` in `apps/codemap/tests/servers.rs` and `a_search_ends_when_nobody_waits_for_it` in `codemap_search` check the same.
- startMcp > stops at once and leaves no search behind: It looks for a process with the name of the TypeScript search. Here a search is a thread and ends with the server. `a_client_that_leaves_frees_its_query` in `apps/codemap/tests/servers.rs` checks that a server with a long query ends at once.
- startHttp > stops the work of a cancelled call: It looks for a process with the name of the TypeScript search. `a_cancelled_call_ends_and_gets_no_answer` in `apps/codemap/tests/servers.rs` and `a_search_ends_when_nobody_waits_for_it` in `codemap_search` check the same.
- startHttp > stops at once and leaves no search behind: It looks for a process with the name of the TypeScript search. Here a search is a thread and ends with the server. `a_client_that_leaves_frees_its_query` in `apps/codemap/tests/servers.rs` checks that a server with a long query ends at once.

### src/application/update-equals-rebuild.test.ts

- an update resolves nothing again for a swap file or `.DS_Store`: It asks for an update of no files, which no command does. Both versions index `.#use.ts` and leave the other three alone.
- an edit > that others can't see leaves the files that import it alone: It counts the calls of a TypeScript function. That is about speed, not about the answer.
- an edit > of a class reaches behind a barrel only the calls that go through it: The same.
- an edit > of a name reaches the files that import the name: The same.

### src/cli/cmd-css-crash.test.ts

- a stylesheet that stops the CSS parser (bun source) > child process > is stopped at the time limit, and the rest is indexed: It looks for the process that the TypeScript version starts for stylesheets. Here a thread reads them. `a_file_that_crashes_or_hangs_does_not_stop_the_others` in `codemap_index` checks the same.
- a stylesheet that stops the CSS parser (bun source) > child process > ends with codemap on SIGTERM, even inside the parser: It looks for the process that the TypeScript version starts for stylesheets. Here a thread reads them. `a_file_that_crashes_or_hangs_does_not_stop_the_others` in `codemap_index` checks the same.
- a stylesheet that stops the CSS parser (bun source) > child process > ends after the current file when codemap is killed: It looks for the process that the TypeScript version starts for stylesheets. Here a thread reads them. `a_file_that_crashes_or_hangs_does_not_stop_the_others` in `codemap_index` checks the same.

### src/cli/cmd-impact-walk.test.ts

- impact while another process writes the index > answers from the last committed index: The command answers right. Then the TypeScript code asks the same index, whose `calls` have a number for the file, and nobody can change that while the other one writes.

### src/cli/cmd-index-killed-update.test.ts

- an update that is killed > leaves the previous index (incremental, at `INSERT INTO bindings`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- an update that is killed > leaves the previous index (incremental, at `UPDATE calls`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- an update that is killed > leaves the previous index (incremental, at `INTO file_churn`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- an update that is killed > leaves the previous index (files, at `INSERT INTO bindings`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- an update that is killed > leaves the previous index (files, at `UPDATE calls`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- an update that is killed > leaves the previous index (files, at `INTO file_churn`): It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.
- a killed run keeps rows and what the index says about them together > for --files on a partial index: It kills an update of the TypeScript code on an index that Rust has made, whose `calls` have a number for the file. `a_run_that_is_killed_leaves_the_old_index` in `apps/codemap/tests/runs.rs` kills updates and full runs of this version.

### src/cli/cmd-query-plan.test.ts

- query --print-plan — legacy calls table > reports full with a note when calls lacks provenance: The plan is the same, and says so. Then the test asks an index of this version whose `calls` have lost a column, which no version makes. An index of an older version is made again before the question, see `an_index_of_an_older_version_is_made_again` in `apps/codemap/tests/runs.rs`.

### src/cli/cmd-sqlite-contention.test.ts

- incremental indexing and JSON queries share a WAL database: It waits for a line that Node prints for `NODE_DEBUG`, and only then lets go of the index. `a_run_waits_while_another_program_writes_for_a_moment` in `apps/codemap/tests/runs.rs` checks the same.

## Right with the release

### src/cli/version-pin.test.ts

- codemap version pin > no pin and same-version pin run this version: The program says `0.0.0` until the release gives it a number.
