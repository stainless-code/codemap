# codemap_impact

How things hang together: who calls a function and what it calls, the way from one function to another, what is around a symbol, and which tests a change concerns. It ports `impact-*.ts`, `possible-calls.ts`, `trace-engine.ts`, `affected-*.ts`, `module-object-uses.ts`, `untied-uses.ts` and what they use from `src/application/`.

```rust
let question = ImpactQuestion { target: "Store.save", ..ImpactQuestion::default() };
let impact = find_impact(&db, Some(&config), &question)?; // `impact`
let way = trace(&db, &config, &TraceQuestion { from: "start", to: "save", ..Default::default() })?;
let around = explore(&db, &config, &ExploreQuestion { names: &names, ..Default::default() })?;
let project = AffectedProject { root: &config.root, modules: &modules, test_reads: &config.test_reads };
let changed = changed_paths(&config.root, paths);
let tests = affected(&db, &project, &AffectedQuestion { changed: &changed, ..Default::default() })?;
```

One function for each question. It takes the open index and gives data for `serde`. As JSON, the data is what `--json` and the servers give today; `Impact` also has a `Display`, the text of the command. `Problem::Refused` is a question that can't be answered as it is asked.

Other crates also use `find_module_object_uses`, `all_module_object_uses` (the rows of the table `module_object_uses`), `lost_imports` (which export an import means whose file isn't there), `ClassMembers`, `find_symbols`, `untied_uses` (what the list of `find-symbol-references` can miss), `walk_with_packages` and the shared conditions in `sql`.

## How it works

1. **`walk`** goes from the target step by step: calls that certainly lead to it, calls through an interface or a base class, and calls of which only the name fits. A caller is listed where it is most certain.
2. **`possible_calls`** looks for callers that the walk can't see, and says what it couldn't check: a name on an object of unknown class, a function or its whole module passed on, an import that leads to no file.
3. **`properties`** and **`target_kind`** answer for targets that nobody calls.
4. **`answer`** puts it together, sorts the near rows first and says in words how many, how sure and where.

**`affected`** follows the imports from the changed files up to the tests. Two ways don't go through the index: a deleted file, whose importers are found by where their imports could have led (`GonePaths` in `codemap_modules`), and a package of the project that is only imported as a whole, because the import ends at its build (`PackageDependents`, also there).

A test can need a file that it doesn't import. Each kind has its place, and all of them give more edges for the walk or more tests at its end:

| Module       | Who loads the file                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `loaded`     | pytest and Python: `conftest.py`, `__init__.py`                                                    |
| `setups`     | the test runner: its config, and what the config or a test script names                            |
| `by_path`    | code that has its path: workers, child processes, `require.resolve`, and mocks in `__mocks__`      |
| `conditions` | whoever runs with another condition of `imports` or `exports`, or with an alias of the test runner |
| `named`      | code that has the name of a package as a text, such as `loadPackage("mqtt")`                       |

They choose too many tests rather than too few, and what they can't read leaves the answer open. `setups`, `by_path` and `conditions` ask the table `file_loads`, which `codemap_loads` fills from the text of each file. Only what the config of a test runner imports is read for the question, and with `--package` the texts in which `named` looks.

A changed lock file or `package.json` stands for the packages that differ (`updates.rs`): whoever imports one of them comes first on the way to the tests. `codemap_lockfiles` compares, the tables `package_imports` and `declared_packages` say who imports. What nobody can know, such as what a plugin of a config reaches, is a warning, and the answer stays open (`"unresolved"`).

The longer queries are `.sql` files beside the code that asks them, with shared conditions in `{braces}`. Rows without an `ORDER BY` come in the order of the joins, which `CROSS JOIN` fixes.

## Checks

```bash
just outside src/cli/cmd-impact*.test.ts
cargo run --profile fast -p codemap_impact --example module_object_uses <index.db>
```

## Differences

- **`impact`, `trace` and `explore` say where a name is that no symbol has,** in the words of `show`: `No indexed file defines "helper", but 1 line of code has it: tool.py:1. Functions are unknown in .py files.` TypeScript stops after the first half.
- **`affected` without an index reads the imports of all files** and makes no index. The TypeScript version makes one of some files, and misses tests: `apps/web/playwright/trial.e2e.ts` of cal.com for a change of `packages/lib/perf.ts`. `summary.coverage` says `full`, because every file was looked at. In n8n it took 36 s instead of 600 s.

  It parses every file of the project and keeps the imports, exports and tests in memory until the answer is there. The next `affected` does the same again. Whoever asks often makes an index first, with `codemap`: all later answers come from that.

- **A function that code replaces (#816).** `api.run()` may reach another function if a file writes to `api.run` or gives `api` to `Object.assign` as the target:

  ```ts
  function run() {}
  export const api = { run };
  api.run = other;
  export function go() {
    api.run();
  } // "1 more place may call it", not a direct caller
  ```

  If `api` is only handed on, as in `register(api)`, the caller stays certain. Else every `console.log(api)` would cast doubt on all of them.

- **`affected` finds who imports a file that isn't indexed:** a picture, a query, a file that `include` leaves out, or the folder of a submodule. After an edit of `logo.svg`, the TypeScript version says "No test file imports `logo.svg`", although `header.ts` imports it and `header.test.ts` tests that.

- **A file that Nuxt may give to all others leaves the answer open too,** if nobody knows here whether it does (`by_framework.rs`): `composables/deep/useCart.ts` counts only if the config says so. All others have imports of the kind `given`, see the README of `codemap_modules`. `affected` says so, with `"unresolved"`, and `impact` on the file as well. The TypeScript version says "No test file imports …" as if that were certain.
- **``import(`./pages/${name}.ts`)`` leaves the answer open.** If the change concerns a file that it may load, `affected` names the place, and `summary.terminated_by` is `"unresolved"`. The TypeScript version says `"exhausted"`, and a CI that runs only the list then misses tests.

- **`import.meta.glob("./pages/*.ts")` and `require.context(…)` import the files that fit,** for `affected`, for `impact` on a file and for the nearest test in `changes`. A new page counts without an edit of the file with the pattern. If a part of the pattern is only known when the code runs, the place is named as above. So it is with an alias that has a name, as in `@pages/*.ts`: only the settings of a build tool say where it leads. If a folder `pages` has files that fit, the pattern may load those, else any file of the package that fits the rest. `@/pages/*.ts` is taken for `src` or the folder of the package. The TypeScript version says "No test file imports it".

- **`git diff --name-only | codemap affected --stdin` reads names in quotes.** Git writes `año.ts` as `"a\303\261o.ts"`. The TypeScript version takes that for the name of the file.

- **`affected` always has the whole project.** The TypeScript version first reads only the files around a change and then answers with `"coverage": "partial"`. Here it is always `"full"`.

- **`impact Shape.width` finds the uses of a member of a `type`,** as it does for an interface (`answer/type_member.rs`). These members are no symbols, only rows in `type_members`. The TypeScript version says `No indexed file defines "Shape.width".` Of 63 projects, 55 have such members, 55,000 in all.
- **`impact` on a constant, a type or an enum says which imports it can't follow,** as it does for a function: `Uses may be missing: 3 files import its name from a path that leads to no file, first …`. The TypeScript version says only `codemap knows of no use of it`.
- **`affected` names imports through an alias that nobody can follow,** if they may mean a file that the change reaches. SvelteKit and Nuxt write the tsconfig with `$lib` or `~` when somebody installs the dependencies. In a fresh checkout of huggingface/chat-ui, 2,510 imports lead nowhere, and for `src/lib/APIClient.ts` the TypeScript version just says that no test file imports it. Here `summary.terminated_by` is `unresolved`, and the answer adds:

  ```text
  codemap affected: `$lib/APIClient` in src/lib/components/NavMenu.svelte and 14 more imports lead to no file, and may mean ones that this change reaches, so tests may be missing.
  ```

- **`impact` names the lines that only have the target as a type.** For a class with `export function open(shop: Shop) {}`, the TypeScript version says "codemap knows of no missing one", and an annotation in Python is no different. Here follows `It is used without a call in 1 line of 1 file, only as a type.` In beets, `Library` has 196 such lines, and the other version names 26 of them. They come after the other uses, and don't change how sure the answer is about the callers.
- **A function and a method with one name in one file are named as two.** `impact load` means both, `load` and `Shop.load`, and the answer says so, with the command that asks for the method alone.
- **`impact` names an import that leads to the target only under a condition.** With `"#state": { "browser": "./client.js", "default": "./server.js" }` in a `package.json`, the index follows an import of `#state` to `server.js`. For `update` in `client.js`, the TypeScript version says that nobody may call it. Here follows ``1 file imports it only under the condition `browser`, first src/index.js:1``, in JSON as `conditional_imports` in `not_checked`. It reads only the `package.json` files above the target. `uses_under_conditions` gives all of these uses for the lists of unused code.
- **`affected` counts files that no test imports:** setup files, configs of a test runner, workers, child processes, mocks and all conditions of a package (see above). `a.test.mjs`, `.mts`, `.cjs` and `.cts` are tests too. The TypeScript version says "No test file imports" them.

  Compared with the files that each test really loads in Vitest, in three projects: all pairs of file and test are in the lists for nest (48,549) and hono (2,469). In xstate 22 of 13,588 are missing, and those answers are `unresolved`.

- **`affected` on a lock file answers for its packages, and `--package` asks for one by name (#839).** The TypeScript version says "No test file imports `pnpm-lock.yaml`", which looks like an answer.

- **`affected` knows every test by its name,** also `a.test.mjs`, `.cjs`, `.mts` and `.cts`. The TypeScript version takes these only if they have a `describe`, `it` or `test`. So for a test that only has `assert(…)`, it says `No test file imports …`. rolldown has hundreds of them, called `_test.mjs`.

- **`affected` refuses a path that was never there.** `codemap affected src/nope.ts` ends with 1:

  ```text
  codemap affected: there is no file `src/nope.ts`. It isn't on the disk or in the index, and Git doesn't know it. Did you mean `src/node.ts`?
  ```

  The TypeScript version says `No test file imports src/nope.ts`, which looks like an answer. A deleted file is known: to Git, to who still imports it, or to `testReads`. Without Git, or in a clone without its whole history, nobody can tell. There the answer comes with a warning. Only paths that nothing else knows are looked for in the history, all of them together: with 21,000 commits, `git diff --name-only main | codemap affected --stdin` takes 1.6 s after 1,000 deleted files, about as long as `--changed-since main`. A path of another worktree is refused too, with the command that asks there.

- **`affected` says when the index is behind.** With `"autoIndex": false` nothing updates it before the answer. After an edit of `a.ts`, the TypeScript version answers from the old index and doesn't mention it. Here a line on stderr comes first:

  ```text
  $ codemap affected
  Working tree has 1 unindexed change(s); run `codemap` or enable watch before trusting structural queries.
  1 test file imports `a.ts`, directly or through other files. …
  a.test.ts	(depth 1)
  ```

- **The order of the fields in JSON.** Rows of `matches` have one order here; in the TypeScript version it depends on the kind of the row.
- `trace` prints the six fields of a hop, also when a project has its own recipe
  `call-path`. TypeScript prints every column of that recipe, which no published
  type could name.

- **A list is only called complete if nobody else can hold the function (#779, #817).** The TypeScript version says "codemap knows of no place that may call it" for all of these:
  - an object that no name leads to: `register({ save() {} })`, `return { save() {} }`, `export default { save() {} }`, `self.onmessage = …`. Whoever gets it can call the function.
  - a default export or a part of an object that is handed on: `register(handlers.part)`. The answer names that line.
  - `const { save } = await import(path)`: the answer names the line. For `default`, only lines in the package of the file count.
  - `(x as any)[Keys.Run]()` with `const Keys = { Run: "save" }`: the call is possible.

  - what code outside of the index calls. For certain: `toJSON`, `then` and the like by JavaScript, and a function with a decorator (`@Get() list() {}`). If no certain caller is known, also:
    - a member of a class that has a decorator, or that extends or implements something from a package (`componentDidMount`)
    - a class that a decorator gets as a type: `add(@Body() dto: OrderDto)`
    - what a published package offers, and the exports of a file that a framework or a tool finds by its name, such as `GET` in `route.ts`
    - an export of a file that nothing imports: a migration, or a setup file that a config names

    With a certain caller, nobody takes the function for unused, and most answers in a NestJS project would have such a sentence.

  `tests/never_complete.rs` combines 19 ways to hand out a function with 10 to get it and 23 to use it. In six projects, 274 of 14,898 answers are no longer called complete. Up to five uses of the name on unknown objects are named with their lines.

- **An answer without a caller and without a use names the lines that break when somebody deletes the thing.** With `export { f } from "./a"` in `index.ts`, and an import in `b.ts` that nothing uses, the TypeScript version ends after `codemap knows of no place that may call it.` Here follows `2 lines in 2 files still import it or pass it on, and break without it, first b.ts:1.` In JSON it's `still_named`. That goes for functions, classes, constants, types and enums, also through several files. `export * from "./a"` still works without `f`, so it isn't named.

- **`new Store()` calls the constructor of `Store`.** `impact Store.constructor` lists who creates the class or one below without a constructor of its own, and the steps behind a function go on through the constructors that call it. The TypeScript version ends there.

- **A place that may call the function is named, also if its function is in the list already.** In `entry() { helper(); api.save(); }`, `helper` leads to `save` for certain, and `api.save()` may be another call of it. The TypeScript version leaves the second one out and calls the list complete.

- **`const { save: a, open: b } = require("./api")` uses both.** The TypeScript version only sees the last one, also with `await import("./api")`, so `save` seems unused. `tests/taken_by_loads.rs` has 74 ways to take something out of a loaded module.

- **A constant is not called unused if something gets its whole module,** as in `register(require("./config"))`. The answer names the place.

## Known limits

- **`x[key]()` with an unknown key on an unknown object** can be any function in any object. An answer doesn't mention it, or every answer would.
- **`use((await import(path)).api)`**: that a whole object is taken out of an unknown file and handed on is only seen if it gets a name.
