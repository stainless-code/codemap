# @stainless-code/codemap

## 0.18.1

### Patch Changes

- [#827](https://github.com/stainless-code/codemap/pull/827) [`4e78104`](https://github.com/stainless-code/codemap/commit/4e78104cf495e91f879fbb75943fa4a5a0a750a8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`css_variables` names the variable in a value such as `var(--space)`.** Before, the value was `var([object Object])`, and `env([object Object])` for `env()`. Inside another function, such as `calc()`, the variable is still missing. The index is built again once after the update.

- [#823](https://github.com/stainless-code/codemap/pull/823) [`1806e6c`](https://github.com/stainless-code/codemap/commit/1806e6c1d9b1f699278894fee3361c1665d86e5f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Files that Nitro loads by their folder are no longer listed as unused.** Next to a `nitro.config.*`, or in a package that declares `nitro` or `nitropack`, everything in `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/`, `modules/` and `utils/` inside of `server/` counts as an entry file, and what these files import counts as reached. Before, `unreached-files` listed all of them, and a gate with the scope `introduced` reported each new API route. In a Nuxt app all these folders count now, not only `api/` and `routes/`.

  Codemap doesn't read the settings of Nitro. If your folder has another name, name it once in the Codemap config: `"entryFiles": ["backend/api/**", "backend/plugins/**"]`. The index is built again once after the update.

- [#824](https://github.com/stainless-code/codemap/pull/824) [`2963b4b`](https://github.com/stainless-code/codemap/commit/2963b4b99335e81597a26b2b0e0fb16c57b02c76) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The gate "New import cycles" fails only for new cycles.** Before, it also failed when a file joined a cycle that was there before, and in a project with a large old cycle that is almost every new file near it. Now such a file passes, and the answer names it: "1 file joined an old import cycle (2 files before, 3 now): src/c.ts". It stands in the terminal, in all formats, in the comment of the GitHub Action, and with `--json` in `grown_cycles`.

  - **A cycle is new** when no two of its files were in one cycle together before.
  - **Two old cycles that become one** count as a new one. Before, they counted only when another file came with them.
  - **`codemap changes`** uses the same rule. Its `import_cycles` has only new cycles, and `grown_cycles` the old ones with more files.
  - **The gate doesn't see** a new way inside an old cycle, such as a new file and a file of that cycle that import each other.

  This goes for every gate on `circular-imports` with the scope `introduced`. For copied code nothing changes: a new copy in an old group still counts.

- [#824](https://github.com/stainless-code/codemap/pull/824) [`5a4a683`](https://github.com/stainless-code/codemap/commit/5a4a683325c3c88ea49e62f2ffe7daa0cc6912cc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An import that brings only types no longer makes an import cycle, also without the word `type`.** With `import { Shape } from "./shape"`, where `Shape` is an interface or a type alias, TypeScript drops the import, so the two files don't load each other. `circular-imports`, the gate "New import cycles" and `codemap changes` counted it before. In NestJS, 11 cycles with 80 files are left of 16 with 131.

  A class, an enum, a default import, `import * as`, `export *` and a name that codemap can't find count as before, and so does every import in a JavaScript file. With `verbatimModuleSyntax` in the tsconfig, only the word `type` decides, because TypeScript then keeps the import.

  The index is built again once after the update.

## 0.18.0

### Minor Changes

- [#808](https://github.com/stainless-code/codemap/pull/808) [`71cb880`](https://github.com/stainless-code/codemap/commit/71cb8808b9c461093aaf2eadbaf991e6ca5c0708) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` follows `api.save()` to the function in the object.** With `export const api = { save() {} }`, a call in any file is now a direct caller of `save`, and the callers behind it are listed too. Before, `impact` only said that the place may call it. This also works for arrow functions, for `Object.freeze`, for objects inside the object, and through re-exports and `import * as`.

  It stays "may call it" when code could replace the function: after `api.save = other`, `register(api)`, or `vi.spyOn(api, "save")` in any file, and when the object holds a spread or a value from elsewhere. `explore` shows the new callers. `trace` still doesn't follow such a call, but its note now points to `impact`.

  `symbols` has a new column, `object_path` (`api.save`). The index is built again once after the update.

- [#803](https://github.com/stainless-code/codemap/pull/803) [`e0c99d7`](https://github.com/stainless-code/codemap/commit/e0c99d7f7276b360c9e5a5b2c53051d50fb664f1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`importers-of-file` answers without indexing the whole project first.** When there is no index yet, or with `--ephemeral`, Codemap looks through the import paths of your files and indexes only the files that import yours. On excalidraw that took 0.4 seconds instead of 2.8, on n8n 16 instead of 134. The rows are the same as with a full index. A later question that needs the whole project still indexes all of it.

  **`affected` finds more tests when there is no index yet:** those that load the changed file only through `vi.importActual`, `jest.requireActual` or the original that Vitest hands to a mock, and those behind a stylesheet with `@import url(./x.css)` without quotes. With a full index they were always listed.

- [#804](https://github.com/stainless-code/codemap/pull/804) [`71a3f9e`](https://github.com/stainless-code/codemap/commit/71a3f9e546fd148750b6b3b1f9ad229aad184efb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap impact Class.property` lists the lines that use a property.** Before, it said that the property has "no direct caller". Now the first line says that it is a property, a getter or a setter, and how many lines use the name. Then come the lines with their code: first those where codemap knows that the object is of this class or interface, then those where only the name fits. For a property of a class, lines that use the name for another, unrelated class are left out and counted. codemap doesn't list the lines that build an object with `scope: …`, and the answer names the search that finds them. For a private `#name` it names the search for all uses.

  When `find-symbol-references` finds nothing for a property, its message now says how many places `impact` finds and where the first one is. Before, it only said to search for the name.

  In JSON, `target.property_kind` says what it is, `target.is_private` marks a `#name`, `summary.uses` counts the lines, and `summary.uses_by_name` those where only the name fits.

### Patch Changes

- [#799](https://github.com/stainless-code/codemap/pull/799) [`4e70f6c`](https://github.com/stainless-code/codemap/commit/4e70f6c216128c144cc958c38af9841af313b23c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A server answers faster when macOS is slow to report changes.** `show`, `impact`, `trace`, `explore` and `changes` over MCP and HTTP wait up to a quarter of a second for the system to report the last edit, and then codemap checks the files itself. After three late reports in a row, it now checks them right away for a minute, before it waits again. The answers count every saved edit, as before.

- [#794](https://github.com/stainless-code/codemap/pull/794) [`24ed22c`](https://github.com/stainless-code/codemap/commit/24ed22ce1c6ce098b96de879a28821a696b96840) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` says "imported by 1 file" now, not "1 files",** in the list of what it didn't check.

- [#796](https://github.com/stainless-code/codemap/pull/796) [`16af9d4`](https://github.com/stainless-code/codemap/commit/16af9d49eb763274f5ec6ab5772ae6475b538104) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The README no longer says that Codemap saves tokens or tool calls,** because our own trials with agents didn't show it. For the same reason, the skill, the rule and the website say what Codemap answers, and not that agents do better with it. `codemap agents status` calls the skill in your project out of date after the update: run `codemap agents install` again. Its example for gates now has `--base origin/main`, which the gates of `codemap gate --init --write` need.

- [#797](https://github.com/stainless-code/codemap/pull/797) [`5e4c448`](https://github.com/stainless-code/codemap/commit/5e4c448843a7494f61af2d3738ba0ea6867965ac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The README shows what you can ask, with the command for each question,** such as who calls a function, which tests a change reaches and what a branch changed. The parameters of the recipes for call paths, type hierarchies, imports, references and renames are described in plain words, in `codemap recipes <id>` too.

- [#812](https://github.com/stainless-code/codemap/pull/812) [`5700f16`](https://github.com/stainless-code/codemap/commit/5700f1658814b9d2b7f4c8acdf1100e1d1b3a82c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An update that you stop halfway no longer blocks the next question.** The first run after an update of Codemap may build the index again. If that run was stopped, `impact`, `explore` and `query` failed with `no such table: files` until you ran `codemap` once. Now the next question builds the index.

## 0.17.0

### Minor Changes

- [#791](https://github.com/stainless-code/codemap/pull/791) [`a08459f`](https://github.com/stainless-code/codemap/commit/a08459f46fad06b287d53eddb38214de71cbf4de) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Six answers say more clearly what they are about, and what they don't know.**

  - **`affected` says first what its list is.** "145 test files import `src/utils.ts`, directly or through other files. codemap doesn't know which of them run a certain function. `impact <function>` lists the callers of one." In the terminal the sentence goes to stderr, and stdout still has only the list. With a `test_glob` it also says which files are counted. With `--with-summary` it is the field `answer`, over HTTP the header `X-Codemap-Answer`.
  - **`impact Cache.get` finds the method of one class.** Before, it said that no file defines it. `Cache#get` works too, and so do `show` and `explore`. `trace` takes such a name when nothing else has the name of the method. When the class doesn't have the member itself, the answer says so and names what the class extends.
  - **`impact` says that codemap doesn't know whether a caller further up runs the function,** because it reads no conditions. The sentence is there only when the answer has callers of callers.
  - **`find-symbol-references` is never empty without a word.** For a property that other files read: "Codemap can't tie any use to `size` of src/c.ts. 3 uses of the name `size` are on objects codemap doesn't know." It also says when a list with rows can miss uses of a member of a class.
  - **`unimported-exports` names the exports that it leaves out** because the code hands on their whole module, when they are at most 10 or when you ask for one file. The new parameter `file_path` asks for one file. `exported-functions-without-callers` does and takes the same. For a file that isn't in the index both say so instead of only `[]`.
  - **Paths in the parameters of a recipe may start with `./`:** `file_path=./src/used.ts` is `src/used.ts`.
  - **What codemap writes into its state folder is no change of yours,** for `affected`, `changes`, `--changed-since` and gates, also when no `.gitignore` of the project names the folder. An edited config or recipe in there is one, now also in `changes`.
  - **Over MCP and HTTP, `impact` takes `symbol` or `name` for `target`, and `show` takes `symbol` for `name`.** The error for any other unknown argument names the right ones in its first line, with the required ones marked.

  What changes for scripts:

  - Over MCP, the first content block of `affected` is the sentence, and the array is the second.
  - The action of `affected` has the type `run-importing-tests` instead of `run-affected-tests`.
  - `codemap affected` without `--json` printed "(no affected test files)" to stdout when there was none. Now stdout is empty then, and stderr says it.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`17620f4`](https://github.com/stainless-code/codemap/commit/17620f4b48b20ab79e7729b7ecce6d4309df78e5) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` marks the callers it only found by their name, and names calls through an interface that a class doesn't name.**

  A name taken out of an object leads to the only function with that name. That is a guess, and it looked like any other caller. Now it says so, and so does each caller behind it:

  ```text
  $ codemap impact setDayCount --direction up
  `setDayCount` has 1 direct caller in 1 file. 1 more caller calls something with that name that codemap can't resolve, so it may be something else (`by_name`). …

  Direct callers:
  store.ts
    2 reset: export function reset() { setDayCount(); }

  Only the name fits, may call something else:
  form.ts
    3 onChange: export function onChange() { setDayCount(); }

  Callers, step 2:
  form.ts page (by name)
  ```

  - In JSON, over MCP and over HTTP, these rows have `by_name: true`, and the call itself has the edge `called_by_name` instead of `called_by`. They come last in their step. `explore` has the same mark.
  - **`const save = hooks.save` counts like `const { save } = hooks`.** A call of `save()` was left out without a word before. When several functions have that name, the call is in `possible_calls` or counted in `not_checked`.
  - **An object can be passed as an interface that its class doesn't name:** `take(new Service())` with `function take(it: Startable) { it.start(); }`. The list for `Service.start` was called `exhausted`. Now `possible_calls` has the line with `it.start()`, when the class has every required member of the interface and a file uses both.
  - **Functions in a `namespace` or `declare module`** get `possible_calls` like methods. A call such as `utils.Rule.create()` that codemap can't follow was left out without a word.

  Compared with the TypeScript compiler on nest, excalidraw and typescript-eslint, 5 of about 9,100 functions and methods had a list that was called `exhausted` and lacked a caller because of these calls. Now none has.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`0e786a4`](https://github.com/stainless-code/codemap/commit/0e786a41a6298e4bb5139e006de5204a6dfa8fe2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` sees calls through a key.** `store["save"]()` had no row in the index, so the list for `save` was called `exhausted` without it.

  - **`x["save"]` is read like `x.save`** everywhere: `impact`, `trace`, `find-call-sites`, `find-references` and your own SQL on `calls` and `references`. A write such as `x["save"] = fn` counts as a write. `exported-functions-without-callers` no longer lists a function that is only called as `lib["save"]()`.
  - **A gate can turn red without a change in your code.** A `banned-call` rule for `console.log` now also finds `console["log"]()`. The same goes for your own gates on `calls` and `references`. Run `codemap gate` once after the update.
  - **A key that can be read off the code**, a constant, an enum member or joined strings (`const key = "save"; store[key]()`, `store[Action.Save]()`, `store["sa" + "ve"]()`), leads to the function when the class of the object is known.
  - **A key that is only known at run time** (`for (const key of keys) store[key]()`) is a place in `possible_calls` for the functions of that object, class or `namespace`. When codemap doesn't know the object, the place counts only for functions that it can hold: `express[type]()` counts for none of yours. The row in `calls` has the name `store[key]` and `callee_resolution_kind` `key`.
  - **`import(name)` with a computed name:** when such a file calls the name of an exported function, `possible_calls` has the line.
  - **`rename` also lists ``lib[`save`]`` and `lib[key]`** under the uses that it didn't rename. It never changes a string.
  - `not_checked.passed_on` has one entry for a name, also when two definitions share it.

  Compared with the TypeScript compiler, 37 of 40 callers through a key in nest are found, none before, and the other 3 are in `possible_calls`. The index is rebuilt once and up to 0.24 % larger.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`ae45381`](https://github.com/stainless-code/codemap/commit/ae45381fb7a6bede441956530069fa7b4dce497c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The lists of unused code no longer lose items without a word.** Two things hid them:

  - **One `import * as x` made every export of that file count as used.** Now `unimported-exports` looks at what the code takes: `x.save`, `x["save"]`, `const { save } = x` or `vi.spyOn(x, "save")` count for `save` alone. The same goes for `await import("./x")`, `require("./x")` and `export * as x`.
  - **An unused import `RED` counted as used because of `Kind.RED`.** `unused-imports` now lists it.

  Three uses count that were missing until now, so the exports they take are no longer listed:

  - `import("./types").Shape` in a type counts for `Shape`.
  - `vi.importActual("./x")` and `jest.requireActual("./x")` count like `import("./x")`, except inside a mock of `./x` itself. `codemap impact` still names what such a mock calls, also through `importOriginal`.
  - ``import(`./langs/${lang}.ts`)`` counts for every file that it can load.

  Where code hands on the whole module (`use(x)`, `{ ...x }`, `x[key]`), Codemap can't tell what is used. Then all exports of the module still count as used, except its types, and a message says so with the place: "2 exports are left out that may be unused. The code hands on the whole module as an object, so Codemap can't tell what is used of it: passed.ts (2) in main.ts:4."

  **What changes for you:**

  - `unimported-exports` and `unused-imports` can have more rows. A gate on them can fail with the same code: look at the new rows, then raise `max`, or use `"scope": "introduced"`.
  - `exported-functions-without-callers` can have fewer rows. It leaves out the functions of a module that is handed on, and the message counts them. It also no longer lists a component that is only used as `<UI.Panel>` after `import * as UI`.
  - `codemap changes` and `codemap impact` know the same forms, so `const { save } = x` is a certain use of `save` now and no longer a possible one.
  - Your own SQL can read the table `module_object_uses`: `module`, `name` (`*` for the whole object), `file_path` and `line_start`. It is filled when a query reads it.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`90d1c0e`](https://github.com/stainless-code/codemap/commit/90d1c0ea656cc4a2cdafaeebf5fcf6d152c70f7f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A failed gate is the first thing in the pull request comment.** Its count, its limit and the `message` from your config come right after the status, then the rows. Notes about changed gates and the gates that pass follow after it. The same goes for `codemap gate --format markdown`.

  - An import cycle is one line with its path, `a.ts -> b.ts -> c.ts -> a.ts`, instead of one line with a file for each file in it.
  - `codemap gate --json` has the `message` of each gate that has one.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`90d1c0e`](https://github.com/stainless-code/codemap/commit/90d1c0ea656cc4a2cdafaeebf5fcf6d152c70f7f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` answers in words first, then shows the code of each call.** The terminal, MCP and HTTP give the same text. The first lines say how many callers there are, how sure that is and where they are:

  ```text
  $ codemap impact createResolutionContext --direction up --depth 1
  `createResolutionContext` has 12 direct callers in 1 file. codemap knows of no missing one.

  By folder: packages/core/injector 12

  Direct callers:
  packages/core/injector/injector.ts
    275 loadInstance: ...this.createResolutionContext(
    351 loadMiddleware: this.createResolutionContext(contextId, inquirer || wrapper),
    …
  ```

  - **"codemap knows of no missing one" is about the direct callers.** Before, a doubt about a caller three steps away stood above a complete list of direct callers. Now the answer says which of the two it means, and names what could hide a direct caller.
  - **When several files define the name,** the answer names them with the callers of each, and says how to pick one. In nest, 3 files define `getArgByIndex`, and their callers are 9, 3 and 1.
  - **An import of the name that leads to no file is named,** such as `import { save } from "@/save"` when only `vite.config` knows `@`. Then `impact save` doesn't say "knows of no missing one". Declared packages and Node's own modules don't count. The fields are in `not_checked.imports_to_no_file`.
  - **A component that imports the object or instance with the function is named** like one that imports the function itself, because codemap doesn't read the calls in `.vue`, `.svelte`, `.astro` and `.mdx` files.
  - **With Nuxt or `unplugin-auto-import`** the answer for an exported function says that it can be used without an import.
  - **Many callers are counted by folder,** and the answer lists the nearest 50 rows, code before tests. It says how to list them all. For a function with 384 callers in n8n the MCP answer has 8,000 characters instead of 99,000.
  - **Classes and interfaces list what extends or implements them,** directly and through others. `impact PipeTransform` was empty in nest, now it has 49 rows. `explore` lists them too.
  - **A caller in a wrapped class field has the name of the field:** `onKey = debounce(() => save())` is listed as `onKey`, no longer as its class.
  - **Types, enums and constants** are named as what they are, with the lines that use them.
  - **An outdated index is named in the text** in the terminal, over MCP and over HTTP, and then no list is called complete. When a file changed after the last index or is gone, the code of its calls is left out and the answer names the file.

  What changes for scripts:

  - **MCP and HTTP answer with the text.** Pass `format: "json"` for fields. `codemap impact --json` still prints JSON.
  - **`limit` is 50 by default (500 before) and only cuts the rows shown.** `summary.nodes` counts all rows. `terminated_by: "limit"` now means that the walk stopped at 500 rows, or at your `limit` when that is higher. The direct callers are always complete.
  - New fields: `answer`, `folders`, `more_folders`, and on a direct caller `call_lines`, `calls` and `call`. New values of `edge`: `extended_by` and `implemented_by`.
  - `possible_calls` is `{total, direct, places, more_places?}`. `direct` places may call the target itself, and they come first. `places_left_out` is gone.
  - `not_checked.module_passed_on` has the lines that pass on a whole module, as `use(module)` does, or the object with the function, as `register(handlers)` does. They were part of `passed_on`. It is `{name, uses, places, more_uses?}` and names every line, up to about 4,500 characters. Both have `only_tests: true` when all lines are in test files.
  - `matches` comes step by step, and within a step the certain callers first.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`e0eab3e`](https://github.com/stainless-code/codemap/commit/e0eab3ed5bec57bdf11123f4031ed4f7485ea60b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **From a subfolder, codemap uses the project around it.** It took the current folder as the project, so in `packages/x` it built a second index there and answered from that: callers in other folders were missing, and functions they use were listed as unused.

  - The project is the nearest folder upwards with a config in `.codemap/`, else the topmost one with an index, up to the root of the Git repository. If there is none, it is the root of the repository. When Git tracks nothing in the current folder, or there is no Git, it is the current folder, as before.
  - When the project is a folder above, one line on stderr names it. `--root .` takes the current folder instead. `--root` and `CODEMAP_ROOT` win, as before.
  - Paths you type are read from the current folder, as with Git: `codemap file two.ts` in `packages/x` means `packages/x/two.ts`. A path copied from an answer works too. If both exist, the one from the current folder wins. In `codemap affected --stdin` the one of the project wins, because `git diff --name-only` prints paths from the root.
  - Over MCP and HTTP, paths count from the project. The start text of the MCP server says so when it was started in a subfolder.
  - `codemap agents install` in a subfolder writes to the project, not into the subfolder.
  - `createCodemap()` without `root` finds the project in the same way.

  An index left behind in a subfolder is no longer used when a folder above has one, and can be deleted. To keep a package a project of its own, give it a config, for example `.codemap/config.json` with `{}`.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`eac30ad`](https://github.com/stainless-code/codemap/commit/eac30add3de7edb7e3a5f39e2940975c21ed8bd6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` no longer calls a list complete when a method is taken out of its object under another name.** After `const { stop: end } = job; end()`, it said that no caller of `stop` was missing. Now it counts these places with the uses it can't place, in a parameter, a loop, a callback or an assignment, with or without a type. A new name for a function of a module that only the run time knows, as in `const { save: s } = require(path)`, isn't noticed yet. The same goes for a method that is taken out and passed on: `const { stop } = job; list.map(stop)`.

  - **An object that is handed on is named** for every function in it. After `export const handlers = { save() {} }`, the lines with `register(handlers)`, `{ methods: handlers }`, `{ ...handlers }`, `return handlers`, `<Box on={handlers} />` or `Object.values(handlers)` are listed for `save`, also after an import under another name. `handlers.other`, `typeof handlers` and `Object.keys(handlers)` hand nothing on.
  - `references.taken_members` is filled for every name, not only for an `import * as x`, and is `[]` where the code takes nothing out of the object, as in `typeof x`. So `const core = await import("./core"); spyOn(core, "load")` no longer makes all other exports of that module count as used in `unimported-exports`.
  - `require(path)` with a path that only the run time knows is treated like `import(path)`: `const plugin = require(path); plugin.save()` may call any exported `save`. Such a `require` has a row in `dynamic_imports` now.
  - `find-references` lists the `stop` in `{ stop: end }` too, as a `member`. Your own SQL and gates on `references` see these rows.
  - A named import of `exports.save = function () {}` isn't followed by codemap, so `impact` shows that line as a use now and doesn't call the list complete.
  - `impact` is faster for some functions with many callers. For `useI18n` in n8n (38,000 files) it needs about a quarter less work than 0.16.0.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`dd94b71`](https://github.com/stainless-code/codemap/commit/dd94b7176a3031a677fd7dfe88310c3bb14c2482) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Three kinds of callers are no longer missing or wrong.**

  - **A method that a subclass overrides:** `impact` on the method of the base class said "codemap knows of no missing one", although other code calls the version of the subclass. These calls don't run the method you asked about, so they still aren't callers, but the answer now says where they are. It does the same for a member of an interface and the classes that implement it:

    ```text
    $ codemap impact readHistory --in src/base.ts --direction up
    `readHistory` has no direct caller.
    No missing caller was found, but 3 calls of its version `Repository.readHistory` in src/repo.ts:12 aren't listed, first src/history.ts:8 (`not_checked`).
    ```

    JSON has them in `not_checked.own_versions`.

  - **A function in a class field, as in `paste = wrap(() => insert())`:** who calls `paste` is now a caller of `insert`, and who only creates the class no longer is. In `calls`, `caller_name` is `paste` instead of the class, so `trace`, `explore` and your own SQL see it too. Code that runs when the object is created, as in `total = count()`, still belongs to the class.

  - **An object of type `Pick<Store, "save">`, `Omit<…>`, `Partial<…>`, `Required<…>`, `Readonly<…>` or `NonNullable<…>`:** a call on it leads to the method of `Store`, also with something added, as in `Pick<Store, "save"> & { id: string }`. Which names `Pick` and `Omit` take or leave out isn't read, because TypeScript already refuses a call of a name that isn't there. `find-symbol-references` left these calls out without a word, and `impact` named them only as possible.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`d729502`](https://github.com/stainless-code/codemap/commit/d7295022c1bcf9614a060c4608f41fce7ef2c3e6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap trace` says when a name isn't in the index.** A typo gave an empty `path` and exit code 0, as if there were no way from one function to the other. Now it is an error that names one or both, with exit code 1, also over MCP and HTTP (status 400).

  ```text
  $ codemap trace --from saveOrder --to sendMial
  {"error":"No indexed file defines \"sendMial\"."}
  ```

  - **Between two known names without a path, `note` says what was looked for,** for example "Codemap found no path from `a` to `b` through calls with `max_depth` 10". When `impact` knows a longer way, it gives the `max_depth` to try.
  - `codemap trace --help` said that `--via` is `all` by default. It is `calls`.
  - `codemap --help` lists `--with-clones`, and `codemap query --help` lists `--ci`.
  - The help texts say in plain words what they called "blast radius", "envelope" or "substrate".
  - Over MCP and HTTP, the error of `impact` for an unknown name says when the index is outdated.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`7f0087e`](https://github.com/stainless-code/codemap/commit/7f0087e0224c4d08bbda0bd785bb669d94558d8a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The new recipe `unreached-files` lists unused files:** code files that no entry file leads to. Files that only import each other are listed as a group. `unimported-exports` doesn't show such a group, because each of its exports has an importer.

  ```bash
  codemap query --recipe unreached-files
  ```

  - **What counts as a use:** an import, also a lazy one, or a path in a script, workflow, config or string, such as `node scripts/release.mjs` in a `package.json`. Patterns and folders count too: `import.meta.glob`, `require.context`, `node jobs/nightly`, `handler: src/jobs/clean.run` in a config, and `join(__dirname, "setups", name)`. It has to come from a file that is used itself. Chains start at the entry files of frameworks and tools, at tests, at what a `package.json` exports, and at your `entryFiles`.
  - **What a row says:** the size of the file, how many other unused files import it (`unreached_importers`), and the comment, document or unused file that still names it (`named_in`).
  - **It lists facts, and you decide.** Codemap can't know about a script that people start by hand, or about a folder that a program or a framework reads. When more than half of the rows are in one folder, a message says how to name it in `entryFiles`. To keep a single file out, write `// codemap-ignore-file unreached-files` into it.
  - **In a pull request,** a gate with the scope `introduced` reports a new file that nothing uses, and a file that lost its last use.

  On cal.com (5,076 code files) the list has 315 rows and takes 0.5 seconds, on n8n without its folder `nodes-base` (27,409 files) 2.1 seconds.

  More files count as entry files now, also in `unimported-exports` and `exported-functions-without-callers`: `*.config.*` next to a `package.json`, names that start with a dot, `.storybook/`, `gulpfile.*`, `Gruntfile.*`, `vitest.workspace.*`, `*.bench.*`, `*.check.*` in `__checks__`, `mdx-components` of Next.js and `_meta.*` of Nextra. Their exports have `is_entry_file` = 1 and come last.

  The recipes about unused code also say when a sparse checkout lacks code files. Your own SQL can read the two new sources: the view `unlinked_files` (no import leads there) and the table `file_mentions` (who names these files), which is filled for each query and never stored.

  The next command builds the index again by itself.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`f160ebc`](https://github.com/stainless-code/codemap/commit/f160ebc901e2fd23c175518417b44b8e4f01bc7a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` lists who uses a component.** Until now it said "has no direct caller" for a React component, with the number of uses and the first place. Now every use without a call is a row with file, line and code, after the direct callers:

  ```text
  $ codemap impact ManagedEventDialog --direction up
  `ManagedEventDialog` has no direct caller. It is used without a call in 2 lines of 2 files.

  Used without a call:
  packages/platform/atoms/event-types/wrappers/EventTypePlatformWrapper.tsx
    352: <ManagedEventTypeDialog
  apps/web/modules/event-types/components/EventTypeWebWrapper.tsx
    35: () => import("@calcom/features/eventtypes/components/dialogs/ManagedEventDialog")
  ```

  - **What counts:** `<Save />`, also under another name or as `<ui.Save />`, a function that is passed on (`list.map(save)`), and a component that loads on demand. For a default export, codemap knows React's `lazy`, `next/dynamic` and `@loadable/component` (not with `resolveComponent`, which can pick another export). `import("./x").then((m) => m.Save)` counts everywhere.
  - **A wrapper of your own** around `import()` stays under `Not checked`, because codemap can't tell what it takes from the file. Every line is named there now, not only the first.
  - **`impact` doesn't follow a use.** For `const Page = lazy(() => import("./page"))`, ask for `Page` to see who shows it.
  - **`changes`** counts such a default export as used in that file, and no longer as "unknown in 1 file that takes the whole module".
  - **`unimported-exports`** does the same, so the other exports of that file can be in its list now.

  In 27 questions about components of cal.com, all 41 uses are listed. In 0.16.0 it was none.

  What changes for scripts:

  - **`summary.nodes` grows, because it counts these rows too. If a gate of yours checks that number, it can turn red without a change in your code.** `summary.uses_without_call` has their number: subtract it to get the old value.
  - The rows have the new `edge` `used_by`, the line of the use in `line_start` and its `code`. When `--limit` cuts the list, callers come first.
  - `not_checked.passed_on` only has functions behind the one you asked for.

### Patch Changes

- [#791](https://github.com/stainless-code/codemap/pull/791) [`ef9e285`](https://github.com/stainless-code/codemap/commit/ef9e285ea0ca2c3fc6301c681a05e7e05fcbb1bc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap apply` and `codemap rename` no longer overwrite an edit that somebody saves while they run.** Before, they wrote what they had read at the start. Now they read all files again before the first write. If one has changed, that is a conflict, and nothing is written.

  Each file is also checked right before it is replaced. If it changed after the first write, only this file stays as it is: the answer lists it under `conflicts`, the written ones under `files`, and the exit code is 1. The terminal names the written files, and the one left alone with the reason.

  Nothing is locked. An edit that is saved in the moment between the last check and the replacement is still lost.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`ada5707`](https://github.com/stainless-code/codemap/commit/ada57072b3a58514245b0fbfbd8102b39f447a1a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An Astro file without frontmatter that starts with many HTML comments no longer hangs the index.** Every further comment nearly doubled the time, and 30 comments took about 40 seconds. Now it takes less than a millisecond, also with hundreds of comments.

  Also, a `---` behind markup is no longer read as the start of the frontmatter when a comment stands before and after that markup.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`5ca9beb`](https://github.com/stainless-code/codemap/commit/5ca9beb5d2b6df29db01c5f8349be0f136fc3396) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`changes`, `gate --base` and `query --base` write only the files that the index of the base commit needs.** Before, they wrote every file of the commit into `.codemap/audit-cache`. In a sandbox that forbids folders such as `.vscode`, as coding agents use it, the command ended with exit code 1.

  - Images, fonts and other files that Codemap doesn't read are empty there. A gate that searches for text still searches all files.
  - If the system doesn't let Codemap write a file of the base commit, such as `.vscode/settings.json`, the command goes on without it and says so in a warning. A gate doesn't count that file as new.
  - The copies of the base are in the folder of `--state-dir` now. Before, they were always in `.codemap/audit-cache` of the project, and `codemap search` listed them as hits. If you use another state folder, you can delete the old `.codemap/audit-cache`.
  - The answers are the same as before.
  - The files of a base of cal.com take 53 MB on disk instead of 228 MB. The first command for a base is a little faster.

  The next command with `--base` builds the index of the base again by itself.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`a58a039`](https://github.com/stainless-code/codemap/commit/a58a039304c0398151c5ad042fff10dd9277dcf9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A gate with a broken query no longer stops the other gates.** The same goes for an unknown recipe or a missing parameter. Before, the whole answer was `Gate "Old names" sql: no such column: nope`. Now that gate fails and says why, and the others are counted:

  ```text
  Gates: fail
  pass  Import cycles (error)  0 found, your limit is 0
  fail  Old names (warning)  can't run: sql: no such column: nope. Use `codemap schema` to list columns.
  ```

  - The exit code is 1, whatever the level of the broken gate.
  - In JSON, over MCP and HTTP and in the library, such a gate is `{name, level, status, error}`, without `count`, `max` and `rows`. HTTP now answers with status 200.
  - SARIF, annotations, Markdown and the comment of the GitHub Action name it too.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`d21dbc5`](https://github.com/stainless-code/codemap/commit/d21dbc53b932d77a948756a193bad2d750788cd1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap changes` no longer runs a `config.ts` or `config.js` of the branch it describes.** Before, a pull request that added such a file got its code run, also in the GitHub Action. Now `changes` follows the same rule as `codemap gate --base`:

  - Plain values in `config.json`, `config.ts` and `config.js` count as before. Codemap reads them from the text of the file.
  - When a value comes from a variable, an import, or a function, the config of the merge base counts for both sides, and the answer says so. **If your config is code,** this is new for you: a setting that you change on a branch shows in `changes` only after the merge, and a config that imports an installed package stops with an error. With plain values, neither happens.
  - `gate --base` reads plain values in `module.exports = { … }` too, so it can tell what a change does to them.
  - The answer names the settings that a change alters, such as `include` or `boundaries`: `changed_settings` in JSON.
  - A `config.ts` with thousands of nested brackets no longer crashes `gate --base`. A config with more than 500 opening brackets or 30,000 characters is treated like one that needs a variable or a function.
  - When `config.json`, `config.ts` or `config.js` is a folder or a pipe, every command says so. Before, the message had no file name, or the command waited forever.
  - `gate --base` compares the settings the same way from any folder.
  - A running `codemap mcp` or `codemap serve` doesn't run a new config for `changes` and for `gate` with `base` either. Other tools still do.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`2433c51`](https://github.com/stainless-code/codemap/commit/2433c51a195854032c27c3648ba786a1fb41069a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap … | head` no longer ends with an error.** When the next command in a pipe stopped reading early, long outputs such as `codemap skill --full` ended in a stack trace with `EPIPE`. Now codemap ends quietly, with the exit code that the answer deserves.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`bf443fe`](https://github.com/stainless-code/codemap/commit/bf443fe5224fc75fc74d84cd34208e8bb7309f3f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A file that is nested thousands of levels deep no longer ends codemap.** One such file, for example 20,000 brackets inside each other, crashed every command that updates the index, and also a running `codemap watch`, `codemap mcp` or `codemap serve`. Now the index is built without the code of that file:

  - Codemap names the file in its warning about files with parse errors. The reason, "nested too deeply to parse", is in `errors.log` and in the table `parse_errors`.
  - `codemap changes` lists the file as not parsed.
  - This covers all kinds of nesting: brackets, functions, JSX, templates, types, long `else if` chains and sums. In n8n and vscode, no file is left out. The deepest code there has about 400 open brackets, and the limit is above 1,500.

  A file that hides its nesting on purpose, with brackets in strings or comments, can still end codemap.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`936865f`](https://github.com/stainless-code/codemap/commit/936865f555018029504f7010e7b4dfbd9666c773) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap apply migrate-import-source` changes `@import url(old.css)` too.** Before, one such line stopped the whole run, and the correct `@import "old.css"` beside it stayed as it was. Now each of these changes:

  ```css
  @import url(old.css);
  @import url("old.css") print;
  @import "old.css";
  @import url(old.css) screen; /* old.css stays here */
  ```

  A new name with a space or a bracket gets its backslashes in `url()`: `url(\(app\)/new.css)`.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`0dafb27`](https://github.com/stainless-code/codemap/commit/0dafb27d503135e71c30371b38f9e22862d0c6dc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An import of a file that isn't indexed is right again as soon as the file comes or goes.** Before, `imports.resolved_path` kept its old value until the importing file changed or you ran `codemap --full`. This concerned styles, images and generated code that Git ignores.

  - When you delete `x.scss`, the import of `./x.scss` leads nowhere with the next command. When a build creates `src/gen/g.ts`, the import of `./gen/g` leads there.
  - The same goes for an alias, a dynamic import, a build of one of your own packages, and a package that you install or remove.
  - A running server and `codemap watch` notice such files too, also in folders that Git ignores. A package that you install or remove counts from the next query or changed file. After an edit inside an installed package, run `codemap --full` as before.

  The next command builds the index again by itself.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`640c1c2`](https://github.com/stainless-code/codemap/commit/640c1c2f1baba2d8c888d08c2c0ba443a981c5ac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A server notices when macOS loses reports of changes.** When the service of macOS that reports changed files is overloaded, it leaves some out without a word. `show`, `impact`, `trace`, `explore` and `changes` over MCP and HTTP could then answer from before the last edit. Now codemap notices the gap, and for ten minutes each of these calls checks the files itself, as the command line always does.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`90d1c0e`](https://github.com/stainless-code/codemap/commit/90d1c0ea656cc4a2cdafaeebf5fcf6d152c70f7f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A query for the calls of a method no longer comes back empty without a word.** The index stores such a call with its object, as `moduleRef.addProvider`. `SELECT * FROM calls WHERE callee_name = 'addProvider'` now brings a message that says so, with the number of calls and the condition that finds them. The message comes with your own SQL in the terminal, over MCP and over HTTP.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`6cb812c`](https://github.com/stainless-code/codemap/commit/6cb812cb19ff7d41ac96e7b8029d65bc5b7ea554) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap query` reads options after the SQL too.** Before, it ignored everything after the SQL without a word. **A CI step written as `codemap query "…" --ci` was always green, whatever the query found. It now checks, so it may turn red.** The rows it reports were there before.

  ```bash
  codemap query "SELECT file_path FROM symbols WHERE complexity > 40" --ci   # exits 1 when there are rows
  ```

  - `--json`, `--summary`, `--changed-since` and all other options also give the same answer before and after the SQL.
  - An option that `query` doesn't know is an error, wherever it stands.
  - SQL without quotes is an error. `codemap query SELECT 1` worked before; write `codemap query "SELECT 1"`.
  - `--save-baseline` and `--baseline` no longer take the SQL after them for the name of the baseline. A name can't contain spaces, so `--save-baseline="a b"` is an error.
  - SQL that starts with a `--` comment line still works. After a separate `--`, nothing is read as an option.

  **`codemap rename` and `codemap apply` no longer skip an option without its value.** In `codemap rename a b --params --yes`, for example with an empty shell variable, `--params` was ignored and the files were changed without it. The same happened with `--max-passes`. Now it is an error and no file changes. `codemap rename` also names an option that it doesn't know, instead of taking it for a name, and shows its help wherever `--help` stands.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`2cbda3e`](https://github.com/stainless-code/codemap/commit/2cbda3e9707694572a254b9c25d5585de69de60d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Renaming a file no longer fails a gate with `scope: "introduced"`.** Findings that were in the file before stay old, committed or not, and also when a whole folder moves. A finding that is new in the renamed file still counts. Codemap takes the renames from Git, so a copy, or a file that changed too much to be called renamed, counts as new. A rename that changes only the case is followed on macOS and Windows too. In your own SQL, the columns `path`, `file_path`, `from_path`, `to_path` and `resolved_path` are followed.

  - **`codemap query --base`** shows the `base_value` of a renamed file too. Before, it was `null`.
  - **`codemap changes`** treats a file that you renamed without `git add` like one that Git knows about. Before, it listed everything in it as moved. It also reports your own files in a folder named `.codemap` below the root.

- [#791](https://github.com/stainless-code/codemap/pull/791) [`3d1b4ca`](https://github.com/stainless-code/codemap/commit/3d1b4caceb32cdd12d808f11cbe39ba1260e2b7f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap schema` lists the views of the index too, not only its tables.** So do `codemap skill schema` and `codemap://schema`. An agent that looks there now finds `framework_entry_files`, `import_only_files`, `import_only_uses`, `package_imports` and `test_files`, which its SQL could already read.

## 0.16.0

### Minor Changes

- [#746](https://github.com/stainless-code/codemap/pull/746) [`a4c83d5`](https://github.com/stainless-code/codemap/commit/a4c83d54886ef92a3dd07f541230e96f720c7b06) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap agents install` replaces `codemap agents init`, and two other leftovers are gone.** It writes one small skill instead of rules, mirrors and sections for nine tools. `agents status` says whether it is up to date, and `agents uninstall` takes it out again, byte for byte.

  In each project where you ran `agents init`, run `codemap agents uninstall` first. It removes what 0.12 to 0.15 wrote, and keeps and names what you changed. Then:

  | Before                                                  | Now                                                              |
  | ------------------------------------------------------- | ---------------------------------------------------------------- |
  | `codemap agents init`                                   | `codemap agents install`                                         |
  | `codemap agents init --force`                           | `codemap agents install`                                         |
  | `codemap agents init --interactive`                     | `codemap agents install --detect`                                |
  | `codemap agents init --detect --mcp --write`            | `codemap agents install --detect --mcp`                          |
  | `codemap agents init --agent claude-code --mcp --write` | `codemap agents install --agent claude-code --mcp`               |
  | `codemap agents init --targets <ids>`                   | `codemap agents install --agent <ids>`                           |
  | `codemap agents init --mcp`                             | `codemap agents install --detect --mcp --print`                  |
  | `codemap agents init --dir <project>`                   | `codemap --root <project> agents install`                        |
  | `--all`                                                 | nothing: `--detect`, or name the tools with `--agent`            |
  | `--mcp-invocation global`                               | nothing: a project without a `package.json` gets plain `codemap` |
  | `--link-mode`                                           | nothing: there are no copies of rules any more                   |
  | `--agent windsurf`, `continue`, `cline`, and Amazon Q   | `--dir <skills folder of the tool>`, and its MCP entry by hand   |
  | `--watch` of `codemap mcp` and `codemap serve`          | nothing: the watcher is on by default, `--no-watch` stays        |
  | `mode: aggregate` of the GitHub Action                  | nothing: it was reserved and always failed                       |
  - **Claude Code doesn't read `.agents/skills`.** A plain `codemap agents install` says so when Claude Code is set up in the project. `--detect` and `--agent claude-code` write to `.claude/skills`.
  - **GitHub Copilot's MCP entry goes to `.mcp.json`** instead of `.vscode/mcp.json`, as its docs say now.
  - **Codemap no longer adds `mcp__codemap__*` to the permissions of Claude Code.** Claude Code asks you the first time.
  - **Your MCP config keeps working.** Configs written until now start codemap with `--watch`. The server starts as before and asks you to delete the flag. If you set `CODEMAP_WATCH=0`, that now counts even next to `--watch`.
  - `codemap` no longer warns at the start about old skill and rule files. `codemap agents status` names them.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`3e4229d`](https://github.com/stainless-code/codemap/commit/3e4229dcdb418cb3619cf275a6e4480abb7710be) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The GitHub Action writes one comment on a pull request and keeps it up to date.** Without any input, it has the facts of `codemap changes` and the result of your gates. Only a gate fails the check. The command `codemap audit` is gone, with its MCP tool and HTTP route.

  Workflow before:

  ```yaml
  permissions:
    contents: read
    pull-requests: write
    security-events: write
  steps:
    - uses: actions/checkout@v4
      with:
        fetch-depth: 0
    - uses: stainless-code/codemap@main
      with:
        mode: audit
        pr-comment: "true"
  ```

  Workflow now:

  ```yaml
  permissions:
    contents: read
    pull-requests: write
  steps:
    - uses: actions/checkout@v4
      with:
        fetch-depth: 0
    - uses: stainless-code/codemap@v0
  ```

  - **Use `@v0` instead of `@main`.** The tag moves with each release, so the Action and the CLI fit together.
  - **The comment is on by default.** It needs `pull-requests: write`. Without it, and on pull requests from forks, the run says so and passes, and the report is in the summary of the run. Turn it off with `pr-comment: "false"`.
  - **`mode: audit` fails with a message that says what to write.** Delete the line.
  - **`base` replaces `audit-base` and `gate-base`.** GitHub warns about the old names and ignores them.
  - **Code Scanning** gets the gates from a step with `mode: gate`, as before. The default mode uploads nothing.
  - **The comment has only the changes of the pull request**, also when the base branch has moved on: the Action compares with the base branch as GitHub merged it. `fetch-depth: 2` is enough for that.
  - **`format: annotations` now shows in the pull request.** Before, the lines only went into the file.
  - **Findings of a subfolder show at the right file** in Code Scanning. The paths in the SARIF file started at `working-directory`, and GitHub looks for them from the root of the repository. Each folder has its own category now.
  - **`output-path` can be absolute** with the upload to Code Scanning, and the output `output-file` is always absolute.
  - The default mode needs this version of Codemap or a later one.

  What to use instead of `codemap audit`:

  | Before                                               | Now                                                                                |
  | ---------------------------------------------------- | ---------------------------------------------------------------------------------- |
  | `codemap audit --base main`                          | `codemap changes --base main` for the facts, `codemap gate --base main` for limits |
  | `codemap audit --base main --ci` or `--format sarif` | `codemap gate --base main --format sarif`                                          |
  | `codemap audit --baseline before`                    | `codemap query --baseline=before-files "SELECT path FROM files"`, once per list    |
  | `codemap audit --deprecated-baseline before`         | `codemap query --baseline=before --recipe deprecated-symbols`                      |
  | `codemap audit --no-index`                           | `codemap gate --no-auto-index`                                                     |
  | tool `audit` with `base`                             | tool `changes` or `gate` with `base`                                               |
  | tool `audit` with `baseline_prefix` or `baselines`   | tool `query` or `query_recipe` with `baseline`                                     |

  These gates count the same rows as `audit --base` did:

  ```json
  {
    "gates": [
      {
        "name": "New files",
        "sql": "SELECT path FROM files",
        "scope": "introduced",
        "level": "error"
      },
      {
        "name": "New dependencies",
        "sql": "SELECT from_path, to_path FROM dependencies",
        "scope": "introduced",
        "level": "error"
      },
      {
        "name": "Newly deprecated code",
        "recipe": "deprecated-symbols",
        "scope": "introduced",
        "level": "error"
      }
    ]
  }
  ```

  - A gate lists what came. For what is gone, use a saved baseline or `codemap changes`. Saved baselines stay as they are.
  - Gates come from the merge base, so they count from the first pull request after the one that adds them.
  - In SARIF, the rule `codemap.audit.files-added` becomes `codemap.gate.<name of the gate>`. Code Scanning closes the old alerts and opens new ones. A result with only a path now has the path as its message.
  - `codemap pr-comment` takes several reports: the JSON of `changes` and `gate`, and SARIF. `--shape` is gone. `--json` prints `{markdown, is_empty}` instead of `{markdown, findings_count, kind}`.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`5ee0f94`](https://github.com/stainless-code/codemap/commit/5ee0f94d26bd7a03da864da74459c702991602cd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The recipes for call sites and uses take `path_prefix` and `row_limit`.** `find-call-sites` and `find-symbol-references` show the first 200 rows, and a message says how many there are. `callee=get` returned 9.2 million characters in n8n.

  ```bash
  codemap query --recipe find-call-sites --params callee=get,path_prefix=src/api/
  codemap query --recipe find-call-sites --params callee=get,row_limit=-1
  ```

  - `find-call-sites` is faster, because it compares each called name once instead of every call.
  - **`rename-preview` says why it lists nothing**, or why `codemap rename` would refuse, for example because the name is a class member. Before, the answer was only `[]`.
  - The text that the MCP server sends at the start names `find-symbol-references` for all uses of a symbol. All recipes that it names take `row_limit`.
  - A decision surface saved from one of the two recipes has to be made again.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`84737ef`](https://github.com/stainless-code/codemap/commit/84737efde041cc644b5fd99377423d8dfbcdffa0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` says how far you can trust its list.** `terminated_by: "exhausted"` stood under lists that left callers out. Now it means that codemap knows of no missing call, and there are two other words:

  - **`callers_may_be_missing`**: calls may lead to a function of the list, and codemap can't tell. `possible_calls` names the places to read, code before tests, for every function of the walk. The answer starts with a sentence that names the first one.
  - **`not_everything_checked`**: no such call was found, and `not_checked` says what could still hide one. The function is passed on without a call or used through its whole module (`<Dialog.Root />`, `lazy(() => import("./page"))`), the same name is used on unknown objects elsewhere, a function or class creates an object that holds it, or a `.vue`, `.svelte`, `.astro` or `.mdx` file imports it, where codemap reads no calls.

  ```text
  # Callers may be missing from this list. codemap can't tell what `workflowService.delete` calls in src/project.service.ts:269, and 12 more like it. …
  # possible_calls
    src/project.service.ts:269 deleteProject: workflowService.delete() may call WorkflowService.delete
  ```

  Compared with the TypeScript compiler on 280 random functions and methods of MobX, Ky, Outline and Vite: no list said `exhausted` with a caller missing, and 470 of 494 missing callers are named.

  Some calls still go unseen: through a key (`x["run"]()`), on a module with a computed name (`import(name)`), and on an object that is passed as an interface its class doesn't name.

  - `possible_calls` has a new shape: `{places, more_places?, places_left_out?}` instead of `{name, count}`.
  - **A name that no file has is an error,** not an empty list.
  - **`--in` (`in`) that matches no definition is an error** that names the files that do define the symbol. Before, the answer was an empty list. `skipped_scope` is gone. A plain file name such as `--in store.ts` works when one definition has it.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`05bc22e`](https://github.com/stainless-code/codemap/commit/05bc22e42415655b3abbdd5a7df0561c347207bd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` says which callers go through an interface or a base class.** A caller that calls an interface or a base class may run another class. Only the call itself said so, and not the callers behind it. Now each of these rows has `via_base: true`:

  ```text
  $ codemap impact archive --in src/flow.ts --direction up
    [1] up called_by nightly (src/jobs.ts)
    [1] up called_via_base deleteFolder (src/folder.ts) (via base)
    [2] up called_by removeProject (src/project.ts) (via base)
  ```

  - **Rows without the mark come first,** also when `--limit` cuts, and a caller that is reachable both ways is one of them.
  - **A member that many classes implement ends the walk.** With more than 5 classes outside tests, its callers are listed with `not_followed: true`, and the answer says `callers_may_be_missing`. Run `impact` for such a caller to go on.
  - **`--skip-via-base` (`skip_via_base` on MCP and HTTP)** leaves these callers out.
  - **More of them are found, and fewer that can't happen.** In nest, 295 calls of `app.close()` now lead to `NestApplicationContext.close`, which only a subclass ties to the interface. A call on an object of another branch of classes isn't listed any more: compared with the TypeScript compiler, 7 of 864 such callers of 300 methods in nest can't happen (271 of 1,129 before), and in TypeORM none of 813 (24 of 835).
  - **Names that only look the same.** Two files can have a constant with one name, such as `export const Roles = Reflector.createDecorator()`. `impact Roles --in <file>` now lists the callers of that one only. A parameter with the name of a function in its file is no caller either. When that function is passed on somewhere, the call is in `possible_calls`.
  - **Class expressions count too.** `export const Dog = class extends Animal { … }` has its callers through `Animal`, and `type_heritage` has a row for it.
  - **An object that may stand in for an interface is no longer `exhausted`.** For a function of an object literal, `possible_calls` or `not_checked` now has the calls of an interface or base member with its name.
  - `explore` has the same marks. `trace` doesn't enter the methods behind an interface, and says so when that is the only way.
  - `via_base` at the top of the answer is now `base_members`. `calls` has the new column `receiver_symbol_id`, the class of the object, and `type_heritage` has `child_class_scope_id`. The index is rebuilt once.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`ac0ac9c`](https://github.com/stainless-code/codemap/commit/ac0ac9ca46f9a4de188ed477715406e8495f5e57) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Calls on a required module lead to the function.** After `const lib = require("./lib")`, the call `lib.run()` now has a target, like after `import * as lib from "./lib"`, also through a barrel and under an exported name. In MobX, whose tests are written like this, `impact` finds hundreds of callers more.

  Codemap rebuilds your index once.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`7b28f27`](https://github.com/stainless-code/codemap/commit/7b28f27f7c23ca8caca3ed5496920db4604602e5) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Codemap reads the imports of `.vue`, `.svelte`, `.astro` and `.mdx` files.** Code that only these files use no longer looks unused. In n8n, `unimported-exports` lists 6,965 exports instead of 8,072, and `exported-functions-without-callers` 368 functions instead of 833.

  - `affected`, `impact` on a file, `importers-of-file`, `fan-in`, `circular-imports`, `package-usage`, boundaries and banned imports follow them like the imports of a `.ts` file: aliases, `tsconfig` paths, workspace packages, and an import that leads to such a file.
  - It reads static imports, `export … from`, `import("./x")` and `<script src="./x.ts">` in every script part, in the frontmatter of Astro and between the text of MDX.
  - **It reads nothing else there:** no components, no templates, no symbols, no calls. An import counts as a use. A name that only a template uses, for example a component that Nuxt imports by itself, is still not known.
  - `codemap rename` and `migrate-deprecated` still don't edit these files and list the lines with the name. `rename` now lists `.astro` files too, and `migrate-deprecated` lists all four. `migrate-import-source` changes the source of an import there.
  - The message "This list is unsafe: … aren't read" only comes when `include` in your config leaves these files out. **If you set `include`,** add `"**/*.{vue,svelte,astro,mdx}"`.
  - Recipes of your own can ask the views `import_only_files` and `import_only_uses`. A recipe that takes a missing row in `references` for "unused" needs them.
  - Gates can count more or fewer rows, because more files are in the index.

  The next command builds the index again by itself.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`4976e97`](https://github.com/stainless-code/codemap/commit/4976e9775aae51c60ee9a14c055035cf12ad638a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Codemap no longer changes your `.codemap/config.json`.** Before, every command sorted its keys, formatted it again and deleted keys that it didn't know. Now it only reads the file. `codemap gate --init --write` is the one command that adds to it.

  **A key that isn't a setting is now an error in `config.json` too**, as it was in `config.ts` and `config.js`. A misspelled `gates` no longer means "no gates":

  ```text
  Codemap config /app/.codemap/config.json: "gate" is not a setting. Did you mean `gates`? Correct the name or delete it. The settings are gates, root, …
  ```

  - **If you see this after the update,** correct the name in the file that the message names, or delete the key. Codemap never used it. This includes notes of your own. `$schema` is allowed, for your editor.
  - A setting that Codemap removed, such as `synthesis`, still only gives a warning. Codemap doesn't delete it from the file any more, so delete it yourself.
  - With `--base`, a wrong key in the config of the base commit only gives a warning. A pull request that corrects it passes.
  - `defineConfig` only gives types now, and Codemap checks the config when it loads the file. To check an object yourself, use `parseCodemapUserConfig`.
  - A `config.json` that isn't valid JSON is named in the error. One with a byte order mark works with Node too.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`b5e267b`](https://github.com/stainless-code/codemap/commit/b5e267b6d29257e2fe40395f16d5bf59ff4a8c0d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A gate counts one finding for one import cycle and one group of copies.** Before, a cycle of five files counted five times. The answer still lists every row:

  ```text
  fail  Import cycles (error)  2 cycles, 7 rows, your limit is 1
  ```

  - **Look at `max` in your gates** on `circular-imports`, `duplicates` and `clones`: it is now a number of cycles or groups. A limit made for rows is too high.
  - **With `scope: "introduced"`**, a cycle or group counts once when it is new or got a new file or copy. It doesn't count when Git sees its files as renamed.
  - **`--summary`, `--group-by` and `--format badge`** count the same way for these recipes. In the JSON of a gate, `count` is the number of cycles or groups, and the new `counted` says both numbers in words.
  - **Your own recipes** can do this too, with a `group:` block that names the column and the noun:

    ```yaml
    group:
      column: cycle_id
      noun: cycle
    ```

  - **`codemap changes`** no longer calls an old cycle new when only the kind of an import in it changed, such as from `import()` to a static import. Gates never did.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`370f308`](https://github.com/stainless-code/codemap/commit/370f3081e4fbea533bde08aa9f1bbd2b343a8ecb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`impact` no longer takes a function that creates an object for a caller of what the object can do.** With `function toTarget() { return { publish() { send(); } }; }`, everything that used `toTarget()` was listed as reaching `send()`, also code that never publishes.

  - `toTarget` is still in the list, with `edge: "created_by"` (downwards `"creates"`), and the walk ends there. To see who uses the object, ask `codemap impact toTarget`.
  - `explore` lists the same callers. `trace` still goes through such an object and marks the hop `creates`.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`9478221`](https://github.com/stainless-code/codemap/commit/9478221ce148b45f7316b40def22a8357d127dee) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The full-text index is gone. `codemap search <text>` replaces it.** It reads the files as they are now, needs no setting and no index, and says which function each line is in. The old search listed every symbol of a file that contained the text.

  | Removed                                                  | Use instead                                                                                             |
  | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
  | `codemap show --query 'text' --with-fts`, also `snippet` | `codemap search 'text'`                                                                                 |
  | `with_fts` of the tools `show` and `snippet`             | the tool `search` with `{ "texts": ["text"] }`                                                          |
  | `codemap --with-fts`, `"fts5": true` in the config       | nothing. Delete the setting; until then Codemap warns that it has no effect                             |
  | `source_fts` in your own SQL, recipes and gates          | the table `hits`: `codemap query --text 'text' "SELECT * FROM hits"`. It has each line, not whole files |
  - `show --query` looks for names only. Its answer no longer has the field `warning`.
  - **The old texts are deleted.** With `fts5` on, the index had a copy of every file, with any password in it. Turning the setting off left parts of it in `index.db`. The first command that updates the index now removes the old index completely, and the snapshots of older versions in `.codemap/audit-cache/`. Your saved baselines, loaded coverage and the run counts of recipes stay.
  - **Restart your editors and Codemap servers after the update, and delete `fts5` from the config.** An older server that still runs writes the texts into the index again with its next call.
  - If an older Codemap server is reading the index at that moment, the command stops and asks you to stop the server first.
  - Codemap can't clean copies that you made of the index, such as a cache in CI or a backup.
  - The index still has short parts of your code: signatures, doc comments, values of constants, notes such as `TODO`, and what a `throw` throws. With `--with-clones`, it no longer has all strings of the code, only short hashes of them.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`741f1e4`](https://github.com/stainless-code/codemap/commit/741f1e45ae95c6cea2a7bfc0a1558e998f848752) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap query --text <text>` gives your SQL every line with that text as the table `hits`.** So you can join a text search with functions, coverage and Git history:

  ```bash
  codemap query --text localStorage "
    SELECT h.file_path, h.line_start, s.name, s.complexity
    FROM hits h JOIN symbols s ON s.id = h.symbol_id"
  ```

  - `--regex`, `-i`, `-w` and `--in` work as in `codemap search`. Over MCP and HTTP, `query` takes `texts`, `regex`, `ignore_case`, `whole_word` and `in`.
  - The table exists for this one query and is never stored. What wasn't searched, such as binary files, is said next to the rows, and so are files that are newer than the index.
  - A server refuses more than 200,000 lines or 30 million characters, and says how to narrow the search. The command has no limit.
  - The new recipe `find-text` lists the lines without SQL, and a gate can use it: [no `localStorage` outside of `src/data`](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/gates.mdx), counted only where a pull request adds it.
  - Your own recipes can do the same: read `hits` and declare a parameter `text`, with a `?` for it in the SQL as for every parameter: `WITH params(text) AS (SELECT ?) SELECT file_path, line_start FROM hits`.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`14653e3`](https://github.com/stainless-code/codemap/commit/14653e3e0145af3512b4db90f9c9a6b19052d1e8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **After a large `git pull`, codemap makes a new index when that is faster.** In n8n (38,000 files) an update after 3,000 changed files took 10 minutes on a laptop. Now the same command makes a new index, in less than 4.

  - The measure is the size of the changed files: from 40 % of all bytes on, codemap makes a new index, in large projects sooner: from 25 % in cal.com and from 10 % in n8n. Fewer than 50 files are always updated. Before, it waited for a third of the number of files. The copy for a new worktree and the base of a gate follow the same rule.
  - Updates that stay updates are faster too: 5 s instead of 8 s after 100 changed files in cal.com. Codemap no longer looks through all JSX elements for each deleted one, asks Git for the history in one go, and follows a changed type only to the calls that go through it.

  The next command builds the index again by itself.

- [#744](https://github.com/stainless-code/codemap/pull/744) [`c81d953`](https://github.com/stainless-code/codemap/commit/c81d953a1dcf7f20f31c5c91f48ad80929f4ab08) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap changes` shows the methods of a class that is new or gone. Before, only the class had a line, so the most complex new code of a change could stay invisible:

  ```md
  - `ChatService` class `server/chat/ChatService.ts:34`, lines 541, used in 3 test files; 15 methods, the most complex:
    - `ChatService.handleLinksShared` method `server/chat/ChatService.ts:163`, lines 79 (94.8%), cognitive complexity 17 (98.6%)
  ```

  - The class and its methods are one entry of the list and take one place of `--limit`. Markdown shows the three most complex methods. JSON has all of them in `methods`, with the same facts as other declarations. `methods` in `removed_without_use_outside` has their names.
  - `declarations` and `left_out` count these methods too, so their numbers are higher than before.
  - A class with methods that got another name is `changed` with `renamed_from`, when at least half of its lines are the same, ten or more. Before, it was removed and added. Its methods are compared with those of the old class.
  - A gone class is in the list, not in `removed_without_use_outside`, when a file outside the change called one of its methods.
  - The short lines of added declarations show the cognitive complexity.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`bda5bf1`](https://github.com/stainless-code/codemap/commit/bda5bf10a9d2d5a8d28117c23a4c43f628a2a9a1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **More calls lead to the method they call.** `impact`, `trace`, `explore` and `changes` now follow an object through the code that hands it on:

  ```ts
  const { agents } = await services(); // a function with one `return`, or a written return type
  await agents.findById(id);

  await Container.get(Runner).run(); // any `get<T>(type: Constructor<T>): T` in the project

  const { WorkflowService } = await import("./workflow.service");
  import("./lib").then((m) => m.load());
  ```

  - In n8n, `impact` finds 39 of 41 endpoints that reach one method (27 before), and 154 of 157 uses of five methods (135 before). Over 43,000 more calls have a target there. Compared with the TypeScript compiler, none of the new ones is wrong in n8n, nest and cal.com.
  - Also followed: `x.a.method()`, object types and type aliases, `x as Store`, destructured parameters, `Promise.all([import(…), …])`, and methods that return one of these.
  - What isn't certain stays without a target and is counted in `possible_calls`: a container from `node_modules`, a function with several `return`s and no written type, type parameters.
  - `changes` finds what the callback of `import("./lib").then(…)` uses, and names taken with `const { load: run } = await import("./lib")`.
  - **`symbols.type_name` is now `value_type`**, as JSON: `"Store"` for `x: Store`, `["Store","new"]` for `= new Store()`, and the way to the value for the rest. A class of a namespace is `["db",".Store","new"]`, and a function now has what it returns. In your own SQL, `type_name = 'Store'` becomes `value_type IN ('"Store"', '["Store","new"]') AND kind NOT IN ('function', 'method')`. `gate --base` takes your gates from the base commit, so the pull request that updates such a gate still fails there once. `calls` has the new column `receiver_type`. The index is rebuilt once.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`813e302`](https://github.com/stainless-code/codemap/commit/813e3025def8892b8dad985792e6e5839329d1fc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **One command for each lookup.** `snippet`, `node`, `symbols` and the tool `apply_rows` are gone. The old names give an error that says what to use. In an MCP client, the tools and the resource are no longer in the list.

  | Removed                                              | Use instead                                                                                |
  | ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
  | `codemap snippet <name>`                             | `codemap show <name> --source`, with the same rows and the same note `[STALE]`             |
  | Tool `snippet`                                       | Tool `show` with `source: true`                                                            |
  | `codemap node <name>`, tool `node`                   | `codemap explore <name>`, tool `explore`. `center` is now in `snippets`                    |
  | `codemap symbols <name>`, `codemap://symbols/{name}` | `codemap show <name> --json`, tool `show`. An unknown name is an error on the command line |
  | Tool `apply_rows`                                    | Tool `apply` with `rows`, with the same checks                                             |
  - `explore` takes `--in <path>` (`in`), shows the source of the asked names first, and says when a name has no definition.
  - `explore --kind` filters the neighbours. To see one kind of definition, use `show --kind`.
  - `explore` cuts a very long definition to leave room for its neighbours. For `App` in Excalidraw, the source was one character.
  - **`codemap apply --rows` refuses `--commit`, `--force` and `--max-passes`**, as MCP and HTTP do. Until now it ignored the last two. Commit rows with `git commit` after the run.
  - The JavaScript API is unchanged.

- [#744](https://github.com/stainless-code/codemap/pull/744) [`155f103`](https://github.com/stainless-code/codemap/commit/155f1037d3e53cd6c102991519a5a436fe30a362) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`package-mismatches` tells a use from a name that only stands somewhere.** In directus, 74 of 199 rows had a wrong or no longer needed reason, most of them the catalog in `pnpm-workspace.yaml`.

  - A catalog entry (`pnpm-workspace.yaml`, `.yarnrc.yml`, `catalog` in a `package.json`) declares a package and is no use of it.
  - `required peer of x` is new: a package that `x` of the same `package.json` needs. The peers come from the installed packages, else from the lockfile of pnpm, npm, Bun or Yarn (from version 2). Without either, a row ends with `; peers not checked`.
  - `possible mention` is new: a script has the word, but not where a command stands, as `add` in `apk add curl`. `include_known_uses=false` keeps these rows, because nobody knows yet. So a gate can find more rows than before.
  - `bun` counts as built in when `@types/bun` or `bun-types` is declared.

  `declared_packages` has the new column `required_peers`, and `package_mentions` has `is_possible`. The next run builds the index again.

- [#744](https://github.com/stainless-code/codemap/pull/744) [`be9894e`](https://github.com/stainless-code/codemap/commit/be9894e3a6e7c939344605744abdf48cec445720) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap search <text>` finds a text in all your files and says which function each line is in.** For an error message, an environment variable, a storage key or a CSS class.

  ```text
  $ codemap search 'Cannot ${'
  4 lines in 3 files contain "Cannot ${".
  code
  packages/core/router/router-explorer.ts
    applyHostFilter  360-447  in RouterExplorer
      442: () => new NotFoundException(`Cannot ${method} ${url}`),
  ...
  ```

  - It reads the files as they are now, also the ones that aren't in the index: `.env`, `.vue`, `.html`. It needs no index and no setup.
  - Code comes first, then tests, then other files. The first line always has the full number. Of more than 50 hits you see a short choice, and what is missing is counted per folder. What wasn't searched, such as binary files or a submodule, is in one line at the end.
  - The function is the innermost one with a name, also when it is returned or passed on. Compared with the TypeScript compiler, 99.8 % of 4,059 hits in vite have the right one. `outer > inner` means that `inner` has no row of its own in the index: ask `codemap impact` for `outer`.
  - `--regex`, `-i`, `-w`, `--in <path>`, `--only code|tests|other`, `-C <N>`, `--limit <N>` and `--json` do what you expect. A regular expression that never ends is stopped after a second, and the file is named.
  - A search in n8n (40,000 files) takes 0.5 to 1.3 seconds. [The guide](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/search.mdx) says what it doesn't find.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`3c85df6`](https://github.com/stainless-code/codemap/commit/3c85df6ae77c6046b31dc56ab1d65e2905ee2a5e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`search` is now a tool over MCP and HTTP, with the same answer as `codemap search`.** Your agent finds an error message, a setting or a CSS class in any file and sees which function each line is in.

  ```json
  { "texts": ["Cannot read"], "only": "code", "in": "packages/core" }
  ```

  - The answer is the short text of the command, or the object of `--json` with `format: "json"`.
  - It reads the files as they are now and doesn't wait for the index. Other tools go on answering while it searches.
  - Two searches run at a time, more wait their turn. A cancelled call stops its search. An answer of more than 10,000 lines is refused.
  - It is for the times when you need that function next, for example for `impact`. For the lines alone, an agent's own search is as good. `codemap skill search` says more.

- [#742](https://github.com/stainless-code/codemap/pull/742) [`c1e918e`](https://github.com/stainless-code/codemap/commit/c1e918e7a0959463261ac54978dfde37fc39dd0f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`ingest-churn`, `validate` and `apply --diff-input` are gone**, with their MCP tools and HTTP routes. The old names give an error that says what to use. In an MCP client, the tools are no longer in the list.

  | Removed                                  | Use instead                                                                           |
  | ---------------------------------------- | ------------------------------------------------------------------------------------- |
  | `codemap ingest-churn`, `ingest_churn`   | `"churn": { "file": "churn.json" }` in the config, with the same JSON                 |
  | `codemap validate`, `validate`           | nothing: every question updates the index first. `git status` lists the changed files |
  | `apply --diff-input`, `apply_diff_input` | `git apply`. A diff from `--format diff` needs `git apply --unidiff-zero`             |
  - **Rows that `ingest-churn` loaded are dropped with this version.** Keep the JSON file and name it in the config. Codemap reads it again when it changes.
  - `churn.file` replaces Git's history. `ingest-churn` only filled the files that Git doesn't know. So the JSON must name every file that you want to rank.
  - When a `churn.file` gives no rows, the message of `churn-complexity` says so.
  - `file_churn.source` is `git` or `config`, no longer `manual`. The table `file_churn_ingest` is gone.

  The index format changed. The next command builds the index again by itself.

- [#746](https://github.com/stainless-code/codemap/pull/746) [`b4c1832`](https://github.com/stainless-code/codemap/commit/b4c183279d107a16a8d705942d7ffa7639f865b0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Source files in folders called `build`, `dist` or `vendor` are in the index when Git tracks them.** Before, Codemap left out these folders by name, so in n8n it didn't know the 12 files in `packages/modules/apps/backend/src/build/`, and in vscode it knew nothing in `build/`.

  - The list of names still counts for untracked files and for projects without Git. A new file in such a folder is indexed after `git add`, also by a running server.
  - `node_modules` stays out, and so does minified code.
  - `excludeDirNames` in your config leaves out tracked files too, as before. **If you commit a build that isn't minified,** such as the `dist/index.js` of a GitHub Action, set it: `"excludeDirNames": ["node_modules", ".git", "dist"]`.
  - Gates can count more rows, because more files are in the index.

  The next command builds the index again by itself.

- [#744](https://github.com/stainless-code/codemap/pull/744) [`a4a33f6`](https://github.com/stainless-code/codemap/commit/a4a33f6426bc94864e039f371d428bd900aef21e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`unimported-exports` knows what entry files re-export, and lists unused re-exports.**

  - What an entry file exports counts as used, through any number of re-exports, `export *` included. `exported_by` says `entry file`, and `include_known_uses=false` leaves the row out. So `"entryFiles": ["db/index.ts"]` is enough for a schema that a tool reads through that file.
  - A re-export that no import goes through has a row of its own, with `kind` = `re-export` and the module in `re_export_source`. `export * from` has the name `*`.
  - `count_test_imports=false` leaves out what test files and test folders export.

  `re_export_source` is now part of what makes a row the same in a baseline or gate. On cal.com the list without known uses grows from 990 to 1,465 rows by the re-exports. With `count_test_imports=false` it loses 122 exports of test files.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`42774bf`](https://github.com/stainless-code/codemap/commit/42774bfd6b1b03351b56ab9dabfa0b8a31241afa) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A new Git worktree starts from an index that exists.** The first command copies the index of another worktree and updates what differs. In a new worktree of n8n (38,000 files) on the same commit it takes 13 s instead of 2 minutes and 19 s on a laptop.

  - The result has the same rows as a full index, also when the worktrees differ in files, `package.json`, `tsconfig.json` or installed packages.
  - Saved baselines and coverage stay in the worktree where they were recorded.
  - One line on stderr names the index that was copied, or says why a new one was made: other settings, another version of codemap, an index that isn't complete, or too many changed files.
  - A project that you copy or move together with `.codemap/` keeps its index. Before, codemap built it again from nothing.
  - The base of a gate is ready sooner, also when a `package.json` or `tsconfig.json` changed since the base: 3.1 s instead of 4.3 s in typescript-eslint, 5 commits back.

  The next command builds the index again by itself.

### Patch Changes

- [#753](https://github.com/stainless-code/codemap/pull/753) [`7b15762`](https://github.com/stainless-code/codemap/commit/7b15762524a717f47bcce76a778430aa1811d994) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A file with very many blank lines no longer slows down the index.** The search for `codemap-ignore-…` comments took a time that grew with the square of the number of blank lines. An index with `reallyLargeFile_test.go` of TypeScript, 584 kB of mostly blank lines, took 40 s.

- [#778](https://github.com/stainless-code/codemap/pull/778) [`805caaa`](https://github.com/stainless-code/codemap/commit/805caaa2fd4c217488d85e0b37055be9d032ec22) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An update after many changed files reads less of the Git history.** With more than 30 changed files (200 with `churn.lines`), codemap asks Git only for the folders that hold them, if ten folders are enough, and otherwise for the whole project. In n8n, with 100 changed files in one package, Git needs 0.5 instead of 1.9 seconds for it and prints 5 instead of 24 MB. The churn numbers stay the same.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`581de5c`](https://github.com/stainless-code/codemap/commit/581de5cbd739e4ab9859935cd23761ee5f6f2c1a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply` and `codemap rename` refuse `--commit` without a message, such as `--commit --yes`. They changed the files and left out the commit without a word.

- [#782](https://github.com/stainless-code/codemap/pull/782) [`bb9f265`](https://github.com/stainless-code/codemap/commit/bb9f2652504d3e517db03a07befe9d89028d2491) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `impact` answers faster in projects where many functions share a name. In vscode, it needs a sixth less computing time and half the memory of 0.15.

- [#782](https://github.com/stainless-code/codemap/pull/782) [`bb9f265`](https://github.com/stainless-code/codemap/commit/bb9f2652504d3e517db03a07befe9d89028d2491) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Every command starts a little faster with Node, about 7 ms on an Apple M4 Max. Codemap keeps its compiled code in `~/.cache/codemap/compiled` (in `$XDG_CACHE_HOME/codemap/compiled` when that is set), on Windows in `%LOCALAPPDATA%\codemap\compiled`. That is about 1 MB for each version. You can delete it, and `NODE_DISABLE_COMPILE_CACHE=1` turns it off.

- [#782](https://github.com/stainless-code/codemap/pull/782) [`94eedeb`](https://github.com/stainless-code/codemap/commit/94eedeb128ad0b5c61c15b5534fa07d841c810be) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap pr-comment -` waits for its input. When the command before the pipe took longer than its own start, it ended with "stdin isn't valid JSON". The same could happen to `codemap apply --rows -` in a project that pins another version.

- [#755](https://github.com/stainless-code/codemap/pull/755) [`ef4c42c`](https://github.com/stainless-code/codemap/commit/ef4c42c44ebf72a421bf2f3b6ded69d2337b3925) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An index run respects the run of another user.** When two users of one machine share a project folder, codemap took the lock of the other one's running process for abandoned. Now `codemap` stops and names the process, and a question on the command line waits for it, up to 30 seconds.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`ade4a55`](https://github.com/stainless-code/codemap/commit/ade4a556167ecb5e06d38573cdccd3e47d06732f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A JSON or config file with one very long string no longer stops the index.** From about 9 MB on, Node ended with "Maximum call stack size exceeded", and Bun missed the names of packages behind such a string.

  A list of more than about 120,000 values inside a `catch` block no longer leaves its file without symbols.

- [#750](https://github.com/stainless-code/codemap/pull/750) [`fb221a0`](https://github.com/stainless-code/codemap/commit/fb221a0ad47a87679e5088f2381babe14b8e09d0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply migrate-deprecated` works under Node again when it checks named imports. It ended with "Too many parameter values were provided".

- [#750](https://github.com/stainless-code/codemap/pull/750) [`2038296`](https://github.com/stainless-code/codemap/commit/20382962d8741a9f3c30701ca3e9c3db487dce97) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`route.tsx` and `route.jsx` below an `app/` folder count as entry files,** as `route.ts` and `route.js` already did. Next.js loads all four. `unimported-exports` and `exported-functions-without-callers` now mark the exports of such a file, for example an `ImageResponse` route, with `is_entry_file` = 1 and list them last.

  The next command builds the index again by itself.

- [#753](https://github.com/stainless-code/codemap/pull/753) [`dbed4a6`](https://github.com/stainless-code/codemap/commit/dbed4a6a8d6fb9785949d73e3c76bdf73f8c272a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Lists of unused code say when an alias of the project can't be followed.** On a fresh clone of open-webui, `unimported-exports` listed 1,567 exports without a word, because SvelteKit had not written the `tsconfig` that explains `$lib/…`. With that file there are 212. Now `unimported-exports`, `exported-functions-without-callers` and a gate on them say:

  ```text
  This list is unsafe: 5,005 imports through aliases can't be followed to the source, so code that only they use is listed as unused. Top: $lib/stores (383), … The tsconfig needs `.svelte-kit/tsconfig.json`, which doesn't exist. Installing the dependencies usually creates it. Then run `codemap --full`.
  ```

  - It counts `$lib/…`, `~/…`, `@/…` and `#…`, and names that `paths` in a `tsconfig.json` declares, when a code file of the project has that path. A package that isn't installed is no alias. Neither are modules that a framework makes up, such as `$app/…` or `#imports`.
  - **Aliases of Nuxt 4 work in `.vue` files.** Codemap now uses the `paths` of a referenced `tsconfig`, such as `.nuxt/tsconfig.app.json`, for every file that its `include` covers.
  - **More entry files:** `middleware` and `proxy` of Next.js, and `src/hooks`, `src/hooks.server`, `src/hooks.client`, `src/params` and `src/params/` of SvelteKit.

  After the update the next command builds the index again by itself.

## 0.15.0

### Minor Changes

- [#701](https://github.com/stainless-code/codemap/pull/701) [`24fb9bd`](https://github.com/stainless-code/codemap/commit/24fb9bd5bce6a58600f175895553021ba2b82557) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The first run with a new base commit takes about half as long and needs less memory. `gate --base`, `audit --base`, `changes --base` and `query --base` copy the index of your project and update the copy to the base commit, instead of indexing it from nothing. On cal.com (6,108 files) the first `gate --base` takes 4.5 s instead of 10.1 s, and 0.3 GB instead of 1 GB.

  - With `clones` on it takes 7 s instead of 13 s, because copied code is searched in the whole project again. Without an index, as on a fresh runner, it takes 14 s instead of 18 s.
  - Codemap still indexes the base from nothing when the settings, a `tsconfig.json`, the entries of a `package.json` or the installed versions of your own packages differ there, or when 50 or more files do and they are more than a third of the project.
  - `audit --base` works with a `databasePath` in the config.
  - The GitHub Action guide shows how to keep the index in the cache between runs.

- [#714](https://github.com/stainless-code/codemap/pull/714) [`b3b8e9c`](https://github.com/stainless-code/codemap/commit/b3b8e9cdc67c5d896ae071549729582ba2b859ea) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A full index is faster, because Git counts added and removed lines only when you ask for it.** For these counts Git compares every version of every file. On excalidraw (4,217 commits) a full index takes 3.0 s instead of 4.7 s. Commit counts, `weighted_commits` and `churn_trend` stay the same.

  - Turn the lines on with `"churn": { "lines": true }` in the config, or with `codemap --with-churn-lines`, which lasts until that setting changes. Codemap then reads the Git history again, and nothing else.
  - `churn-complexity` shows them: `lines_added` and `lines_removed` say how many lines the commits of a file added and removed.
  - Without the setting, both columns are `null` (not measured). An answer that has them says so and names the setting.
  - A partial clone never downloads old files for them. With the setting on, the message says what the clone lacks.
  - Files that Git treats as binary, for example a `package-lock.json` with `-diff` in `.gitattributes`, now have rows in `file_churn` with their commits, so source files among them can appear in `churn-complexity`. Before, only partial clones had them. Their lines are `null` if Git treats the file as binary in any of the commits, also with the setting on.
  - `churn.file` and `ingest-churn`: rows without `lines_added` and `lines_removed` are stored as `null`, no longer as 0, and an answer that has them says so. Load the file again to replace the zeros of an earlier `ingest-churn`.

- [#701](https://github.com/stainless-code/codemap/pull/701) [`abfa31d`](https://github.com/stainless-code/codemap/commit/abfa31db6da0d9088f301757727d2f6cbebc4c93) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A project can name the files that something loads without an import**, such as migrations that run by their folder:

  ```json
  { "entryFiles": ["db/migrations/**", "**/*.credentials.ts"] }
  ```

  - `unimported-exports` and `exported-functions-without-callers` mark these files with `is_entry_file` = 1 and list them last. Rows are not dropped. The new column `entry_rule` says why a file counts: `built-in` or `setting`.
  - Your own recipes that read `framework_entry_files` get these files without a change. The view has the new column `rule`.
  - The patterns are SQLite GLOB, as in `boundaries`. A pattern that matches no indexed file is named in a message.
  - A change of the setting counts from the next query on, also in a running MCP or HTTP server. `gate --base` takes it from the merge base.

  The index format changed. The next command builds the index again by itself.

- [#709](https://github.com/stainless-code/codemap/pull/709) [`a7aa087`](https://github.com/stainless-code/codemap/commit/a7aa0879d0991a7e4faf3ef7b0f6044b82c6f82e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A gate shows the messages of `codemap query`, and a comment always fits on GitHub.

  - A gate says when its list is unsafe, for example because imports of the project's own packages can't be followed or `.vue` files aren't read. Before, only `query` said so, and a gate could fail for code that is used without a word about it. All other messages of `query` are there too, such as missing coverage data. They don't change whether a gate passes. With `--json`, they are the list `warnings` on the gate.
  - The Markdown of `gate`, `changes` and `pr-comment` stays below the 65,536 characters that GitHub takes. Before, a comment with many failing gates could be refused. Every gate keeps its result. Rows are left out evenly, and each list says how many are missing and which command lists all.

- [#709](https://github.com/stainless-code/codemap/pull/709) [`ac281d4`](https://github.com/stainless-code/codemap/commit/ac281d4173bb6f17963f55b610087fca244fd610) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A gate counts all rows of a recipe. Before, it counted only the first ones where the recipe shortens its list, such as the first 50 of `unimported-exports`, and didn't say so. **Counts can go up:** a gate that passed because of the shortened list can fail now. Run `codemap gate` once with the new version, and raise `max` where the new count needs it.

  - This goes for all scopes, for both sides of an `introduced` gate, and for the first 50 or 20 groups of `clones` and `duplicates`. You can remove `"row_limit": -1` from your gates. Other parameters, such as `min_lines`, keep their default.
  - A `row_limit` or `group_limit` that the gate sets itself stays. When it cuts rows, the answer now says how many there are, in every format. With `--json`, it is in `warnings` on the gate.
  - A project recipe with a `row_limit` takes part when it names the value that shows all rows: `no_limit: -1`. Without it, its default counts, and the gate says when that cuts rows.
  - **The `signal_id` of recipes with a `row_limit` or `group_limit` changes once.** These two parameters are no longer part of it, so a finding has the same id in a short list, in the whole list and in a gate. Make a saved decision surface again before you compare it with new ids.

- [#701](https://github.com/stainless-code/codemap/pull/701) [`101399d`](https://github.com/stainless-code/codemap/commit/101399d796dec5deef11fc60c79eedb7dbf1ed55) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap changes` names what a change left without a use, the packages it adds and removes, and better tests:

  ```md
  - Lost the last use: `helpIcon` `packages/excalidraw/components/icons.tsx:1935` (package export)
  - Lost the last use outside of tests: file `packages/excalidraw/components/Popover.tsx` (package export)
  - Package `radix-ui` added to `packages/excalidraw/package.json`: imported by 24 files
  ```

  - `lost_last_use` lists exports and files that something used at the base commit and nothing uses now, also when the change doesn't touch their file. Each entry says who used it, which tests still do, whether a package exports it or a framework loads it, and where Codemap can't tell.
  - `declared_packages` lists each package that a `package.json` gained or lost, with the number of files that import it now. It names the files that still import a package without a `package.json` above them that declares it. If no import was found, it says which script or config file names the package.
  - `unknown` no longer counts a `package.json` whose packages are listed. One with broken JSON is under `not_parsed`.
  - A test file that the change edits is named before a nearer one when it reaches the declaration through imports. `nearest_test` has `in_change` for that, and `used_in.test_files` starts with the edited tests, no longer with the others.
  - The Markdown is shorter: "used in 3 files, 1 unchanged" instead of "used in 3 files, 1 outside this change", and "nearest 2 imports away" instead of "nearest test 2 imports away".
  - MCP, HTTP and the comment on a pull request have the same.

- [#714](https://github.com/stainless-code/codemap/pull/714) [`c15abcc`](https://github.com/stainless-code/codemap/commit/c15abcce2695820bd4d1754f007debb54269b3ac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Guessed calls and two tables with doubled content are gone.** No command and no recipe read them, so all answers stay the same.

  | Removed                                                                               | Use now                                                                                  |
  | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
  | Config `synthesis` with `heuristicCalls`, and `calls` with `provenance = 'heuristic'` | nothing: Codemap no longer guesses calls through JSX and event names                     |
  | Table `evented_calls`                                                                 | nothing: it only served the guessed calls                                                |
  | Table `jsdoc_tags`                                                                    | the text in `symbols.doc_comment`                                                        |
  | Table `unresolved_calls` and `meta.unresolved_calls_residual`                         | `SELECT * FROM calls WHERE callee_resolution_kind = 'unresolved' AND is_method_call = 0` |

  **`synthesis` in your config has no effect any more.** Everything works as before, and a message asks you to delete it. Codemap removes it from `.codemap/config.json` by itself.

  Your own SQL on a removed table fails with a message that names the replacement. `creates` rows (functions that a function builds and returns) stay.

- [#716](https://github.com/stainless-code/codemap/pull/716) [`5babc07`](https://github.com/stainless-code/codemap/commit/5babc0701a6b74a5bc3a4b7401dd0cc2437a9c64) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **The new recipe `package-mismatches` compares `package.json` files with the imports**, in both directions:

  ```bash
  codemap query --recipe package-mismatches
  ```

  - `not imported`: a package is declared, and no file imports it. `evidence` says what was looked at: a script or a config file names it (`found_at` says where), another package uses it, it isn't installed, or no mention was found.
  - `not declared`: a file imports a package that no `package.json` above it declares.
  - A use counts for the nearest `package.json` that declares the package. `tsc` counts for `typescript`, `x` for `@types/x`, and `react` in an ESLint config for `eslint-plugin-react`.
  - `--params include_known_uses=false` leaves out packages with a known use. A gate with that and `"scope": "introduced"` finds a package that a pull request adds and doesn't import.

  For your own SQL there are the tables `declared_packages` and `package_mentions` and the view `package_imports`.

  By default Codemap now also indexes `.toml` and `.prisma` files, `Dockerfile*`, `Makefile`, files such as `.babelrc`, and the Git hooks `pre-commit`, `pre-push` and `commit-msg`. These new files are read only for the names of your declared packages: the index stores no comment, value or other word of them. From the config files that were indexed before, `package-mismatches` adds only such names too. Files that often hold credentials stay out: `.npmrc`, `.netrc`, `.pypirc`, `.terraformrc`, `.curlrc`, `.wgetrc`, `.envrc`, shell files such as `.bashrc`, `credentials.toml` and `secrets.toml`. Only with `--with-fts` does the index store the whole text of every indexed file.

- [#712](https://github.com/stainless-code/codemap/pull/712) [`9cc6e61`](https://github.com/stainless-code/codemap/commit/9cc6e61a3abdd15c173ed78adba1cd40601f720f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Your agent gets the whole start text of the MCP server. Before, it had 27,000 characters, and Claude Code cut it after the first 4,096, before the part that says which question goes to which tool.

  - The start text has at most 2,000 characters now: what Codemap is good for, which question goes to which tool, the rules against wrong answers, and how to read more. It no longer has a map of your project; the tool `context` has it.
  - **The resource `codemap://recipes` is a short list** with the id, one sentence and the parameters of each recipe: 13,000 characters instead of 215,000. `codemap://recipes/<id>` has everything about one recipe, SQL included. If you read the long form over MCP or HTTP, read the recipes one by one, or use `codemap recipes --json`, which hasn't changed.
  - The descriptions of `changes`, `gate` and `verify` say how to read a zero, how to cite a gate finding, and what to do with an outdated citation.

- [#714](https://github.com/stainless-code/codemap/pull/714) [`07e3410`](https://github.com/stainless-code/codemap/commit/07e3410383d7ea8e29646bf737b4021f4b1dfa2f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **An `introduced` gate counts old code as new far less often**, because the key that says which finding a row is depends less on other code. On 60 merged changes of excalidraw, nest and cal.com, `find-await-in-loop` reported 56 new rows, of which 33 were old code. Now it reports the other 23.

  - **Unnamed functions**: a function added at the top of a file shifted the numbers in `caller_scope`, such as `run.$anon_4`, so every `await` or call below it in an unnamed function counted as gone and new. Keys now leave the number out: `run.$anon`. This goes for `find-await-in-loop`, `find-call-sites`, and your own recipes and SQL with such a column. The rows still show the number.
  - **`duplicates` in a gate counts all places of a group**, not only the first 10, so an old copy no longer counts as new because another one went away. **Counts can go up**, so run `codemap gate` once and raise `max` where the new count needs it. `codemap query --recipe duplicates` still shows 10 places per group, and all of them with `group_limit=-1`.
  - **`visibility-tags`**: a changed signature no longer makes the tag of a function a new finding.

  **Some `signal_id` values change once**: all of `visibility-tags`, and those of rows with `$anon_` or `$member_` in a key column, such as `caller_scope`. Make a saved decision surface with such rows again before you compare it with new ids.

- [#718](https://github.com/stainless-code/codemap/pull/718) [`a72afd9`](https://github.com/stainless-code/codemap/commit/a72afd936985d97c5b7ec440bb69d50546f356ba) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap gate --init` gives you gates to start with.** It shows the gates and what each one asks. With `--write` it adds them to `.codemap/config.json`, where you change or delete any line. Nothing is on by default.

  ```bash
  codemap gate --init
  codemap gate --init --write
  codemap gate --base origin/main
  ```

  - **New import cycles** (`circular-imports`, `error`): Which files are in an import cycle now and weren't before?
  - **New complex functions** (`functions-by-cognitive-complexity`, `warning`): Which functions have a cognitive complexity of 25 or more now and hadn't before?

  - Your gates and settings stay as they are, and a gate that you have already is skipped. A `config.ts` or `config.js` is never edited: you see what to add.
  - `--json` gives the same as data, so that an agent can show it to you before it writes. `codemap skill gates` tells it when to offer this.
  - On 80 merged changes of cal.com, excalidraw and nest, 2 of 8 rows weren't worth a look. [The guide](https://github.com/stainless-code/codemap/blob/main/apps/docs/content/guides/gates.mdx#start-with-two-gates) says how long the gates take and when to leave one out.

- [#701](https://github.com/stainless-code/codemap/pull/701) [`bdb0d47`](https://github.com/stainless-code/codemap/commit/bdb0d475c7a3e043b1ef80fb9ab8c6a4dce69824) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`unimported-exports` says more about each row**, so that you can ask for the rows that matter:

  - The new column `exported_by` says that a file which a `package.json` names exports the name, also through a barrel: `public package`, or `private package` when that `package.json` has `"private": true` or no `name`. Rows of public packages are now listed after the rows that are used in their own file, before entry files.
  - `is_entry_file` is 1 for `*.stories.*` files, also in `exported-functions-without-callers`.
  - `export * as Radio from "./radio"` counts like a namespace import of `./radio` when something imports `Radio`. Names in `./radio` are no longer listed then.
  - `--params include_known_uses=false` leaves out rows that are used in their own file, exported by a public package or in entry files. By default all rows stay in the list.
  - `--params count_test_imports=false` treats imports from test files as no use, to find what only tests use.

  For your own SQL: `package_entries` has the new column `is_private`. In `re_export_chains`, `export * as X from "./f"` now ends at the whole module, with `to_name` = `*`; before, `to_name` was `X`.

- [#714](https://github.com/stainless-code/codemap/pull/714) [`353547c`](https://github.com/stainless-code/codemap/commit/353547ce52c491f121f507493162d85b6b523c88) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A tool refuses an argument that it doesn't know, over MCP and HTTP. Before, it ignored the argument and answered as if nothing was wrong: with `row_limit` next to `params` instead of inside it, your agent got the first rows and took them for the full list.

  - The error names the argument and the ones the tool has. For a parameter of the recipe it shows the right place: `params: {"row_limit":-1}`. The same goes for the statements of `query_batch`, `codemap query batch`, and the options of `gate()` in the Node API.
  - If your script sends extra fields to `POST /tool/{name}`, remove them: the answer is a 400 now.
  - The description of `impact` says that `line_start` is where the caller is defined, and which recipe gives the line of each call. Agents took the one for the other.

### Patch Changes

- [#712](https://github.com/stainless-code/codemap/pull/712) [`fcada3b`](https://github.com/stainless-code/codemap/commit/fcada3b812420ca21b5bbdd8ee3bff8833bf36da) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **A server no longer answers from before an edit.** Over MCP and HTTP, `show`, `snippet`, `impact`, `trace`, `explore`, `node`, `changes` and `audit` could answer from the old index for up to a second after a file was changed, created or deleted, and didn't say so. Now an answer counts everything that was saved before the call.

  - The first answer after an edit comes as soon as the index is updated, without waiting for more changes: about 0.45 s on excalidraw.
  - While many files change, a call waits only for the changes from before it.
  - On macOS a call without an edit before it takes 7 to 9 ms longer, and about 50 ms in total when calls follow each other directly, because the system reports changes with a delay.

  What a server guarantees, and what it can't: see "Index lifecycle" in the docs.

## 0.14.1

### Patch Changes

- [#694](https://github.com/stainless-code/codemap/pull/694) [`ca26498`](https://github.com/stainless-code/codemap/commit/ca26498ead7abdafd60bd7a335a374accbb4fc68) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - An `introduced` gate no longer reports a function or file that was over the limit before, when only its number changed. Before, a function that got simpler, from 65 to 62, counted as introduced.

  This applies to the recipes that measure something: `churn-complexity`, `exports-by-coverage`, `fan-in`, `fan-out`, `files-by-coverage`, `files-largest`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score`. Their rows are now told apart by the file or function they are about, instead of by all columns. For functions that is the file, the name and the class or function around it, which the new column `parent_name` of `churn-complexity`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score` shows. Functions with the same name in the same place are told apart by count.

  It also applies to the recipes whose rows say more than what they found, such as a reason or a count: `call-path`, `clones`, `copies-of-file`, `deprecated-symbols`, `duplicates`, `env-var-audit`, `exported-functions-without-callers`, `find-await-in-loop`, `find-barrel-files`, `find-by-param-type`, `find-call-sites`, `find-decorator-usage`, `find-dynamic-imports`, `find-export-sites`, `find-import-sites`, `find-jsx-usages`, `find-skipped-tests`, `find-swallowed-errors`, `find-symbol-references`, `importers-of-file`, `migrate-deprecated`, `package-usage`, `public-api`, `rename-preview`, `rule-violations`, `tests-by-file`, `type-ancestors`, `type-descendants`, `unimported-exports` and `visibility-tags`. Before, an old export without an importer counted as introduced when its own file started to use it.

  - A function that was over the limit and gets worse isn't introduced either. `codemap query --recipe <id> --position --base <ref>` shows the number next to that of the base.
  - **The `signal_id` and `row_key` of these recipes change once.** From now on they stay the same when the number, the reason or another detail changes. Make a saved decision surface again before you compare it with new ids.
  - `query --baseline` uses the same rule, for every recipe with an `identity:` or `measure:` block. So `circular-imports` no longer lists a file again because its cycle has another path. Save a baseline of the four recipes with the new column `parent_name` again; all others keep working.
  - Project recipes with a `measure:` block and without `identity:` use the `path` and `name` columns of `measure:`. Add `identity:` when the recipe lists several things under one path and name.
  - An `introduced` gate that needs coverage or Git history can't run any more, and says why. Before, it compared with a base without any data and reported every row. Use `scope: "changed"` or `"all"`. Recipes that only add coverage to their rows, such as `fan-in`, work as before.

## 0.14.0

### Minor Changes

- [#678](https://github.com/stainless-code/codemap/pull/678) [`20f2f0f`](https://github.com/stainless-code/codemap/commit/20f2f0f52e7292029b2520c73754811cd2220135) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Breaking:** a count of what was not measured is `null` instead of `0`, and a badge says how many rows there are instead of judging them. "Not measured" is the same decision that makes a gate fail: no coverage is loaded, there is no Git history, copied-code detection is off, and so on. The message that says why is unchanged, and a real 0 stays 0.

  | Command                             | Before                                          | Now                                                   |
  | ----------------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
  | `--summary --json`, not measured    | `{"count":0}`                                   | `{"count":null}`                                      |
  | `--summary`, not measured           | `count: 0`                                      | `count: not measured`                                 |
  | `--format badge`                    | `codemap: 2 issues`, `codemap: clean`           | `codemap: 2 found`, `codemap: 0 found`                |
  | `--format badge`, not measured      | `codemap: clean`                                | `codemap: not measured`                               |
  | `--format badge --badge-style json` | `schema`, `label`, `message`, `count`, `status` | `schemaVersion`, `label`, `message`, `color`, `count` |
  - With `--group-by`, the counts of `--summary` are `null` too.
  - `--baseline`, with or without `--summary`, prints `not measured` instead of `0 rows` and "no diff", with `current_row_count`, `added` and `removed` as `null` in JSON. `--save-baseline` and `save_baseline` refuse an answer that was not measured. Save a baseline again if coverage was missing when you saved it.
  - The badge counts every row, like `--summary`. It left out rows without a file path, so `index-summary` was `clean`.
  - The JSON badge has the format of a shields.io endpoint badge, plus `count`. It has no `status` any more: test `jq -e '.count == 0'` instead of `.status == "pass"`, or write a gate. `count` is `null` when not measured, so that test fails then.
  - MCP and HTTP answer the same with `summary`, `baseline` and `format: "badge"`.
  - `save_baseline` over MCP and HTTP takes `params` with a recipe, and uses their defaults.

- [#680](https://github.com/stainless-code/codemap/pull/680) [`0879eae`](https://github.com/stainless-code/codemap/commit/0879eae3cfde76d60154e12dc7c65b896b45f184) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap changes` describes a change in numbers, for whoever reviews or continues it:

  ```bash
  codemap changes --base main
  ```

  For each function, method, class, component, type and constant that was added, changed, removed or moved since the merge base, it says where it is used and how many of those files the change doesn't touch, how long and complex it was and is, where that stands in the project, which test uses or reaches it, and which package entries export it. It also names exports that packages gained or lost, removed exports that are still imported, new import cycles, and what Codemap can't know about the change.

  - What only the change itself uses gets one short line at the end.
  - No grades and no advice. The list is ordered by measured values, cut at `--limit` (default 30), and says how much it left out.
  - Markdown by default, `--json` for every place of use.
  - Names from the code are always printed as code, so a file or branch name can't put links, images or mentions into the comment. `codemap gate --format markdown` and `codemap pr-comment` do the same now.
  - MCP and HTTP: the tool `changes`. GitHub Action: `mode: changes`, with `pr-comment: true` as a comment on the pull request.

- [#673](https://github.com/stainless-code/codemap/pull/673) [`08448fc`](https://github.com/stainless-code/codemap/commit/08448fcccc474b1a57fdb0edbb7a7c8ed24e2713) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Answers state facts: names say what is measured, and a value that was not measured is `null` instead of `0`. Asking for a renamed recipe fails and names the new one; there are no aliases.

  **Renamed recipes**

  | Before                      | Now                                  |
  | --------------------------- | ------------------------------------ |
  | `untested-and-dead`         | `exported-functions-without-callers` |
  | `worst-covered-exports`     | `exports-by-coverage`                |
  | `high-crap-score`           | `symbols-by-crap-score`              |
  | `high-cognitive-complexity` | `functions-by-cognitive-complexity`  |
  | `churn-complexity-hotspots` | `churn-complexity`                   |
  | `clone-hotspots`            | `files-by-duplicated-tokens`         |
  | `find-leftover-console`     | `find-console-calls`                 |
  | `stale-imports`             | `unused-imports`                     |

  Use the new names in gates, in `codemap-ignore` comments (a message names the first file with an old one), in project recipes that replace a bundled one, and save baselines of these recipes again. `codemap gate --base` reads an old name at the merge base as the new one, so the pull request that upgrades can pass.

  **Renamed and removed columns**

  | Recipe                               | Before                                      | Now                                                               |
  | ------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------- |
  | `churn-complexity`                   | `hotspot_score`, `hotspot_score_normalized` | `churn_complexity_score`, `churn_complexity_score_normalized`     |
  | `symbols-by-crap-score`              | `effective_coverage_pct`, `coverage_source` | `coverage_pct`, always measured                                   |
  | `exported-functions-without-callers` | `confidence`                                | read `coverage_pct` (0 or `null`) and `is_entry_file`             |
  | `find-decorator-usage`               | `target_symbol_id`                          | removed: a row number of the index that changed with every update |

  **Renamed commands:** `codemap dead-code` is `codemap no-callers`, `codemap hotspots` is `codemap most-imported`, `codemap coverage-gaps` is `codemap least-covered`. An old name fails and names the new one.

  **Not measured is `null`**

  - `exported-functions-without-callers` and `exports-by-coverage`: `coverage_pct` is `null` for a function without measured coverage, and 0 only when the tests never ran it.
  - `symbols-by-crap-score` no longer estimates coverage from imports. Functions without measured coverage have no score and are not listed. Without any coverage the list is empty, a message says so, and a gate on it fails.
  - `call-path`: `line_start` is `null` for a step between two files, which was 0.
  - Recipes that show coverage say so when none is loaded, also `fan-in`.

  **Limits are parameters:** `fan-in`, `fan-out`, `files-by-coverage`, `files-largest`, `functions-by-cognitive-complexity`, `symbols-by-crap-score`, `large-functions`, `visibility-tags` and `exports-by-coverage` take `row_limit` (-1 for all). The defaults are the old limits.

  **Recipe actions** say what a row is and how to look closer, not what to do about it. These types have new names: `review-churn-hotspot` → `review-churn-complexity`, `flag-caller` → `review-deprecated-uses`, `review-stability` → `review-fan-in`, `review-coupling` → `review-fan-out`, `prioritise-test-targets` → `review-file-coverage`, `split-file` → `review-file-size`, `review-for-deletion` → `review-uses`, `review-test-coverage` → `review-test-files`, `flag-non-public` → `review-visibility`, `add-test-suite` → `review-export-coverage`, `remove-stale-import` → `remove-unused-import`.

  The catalog groups `CI / dead code / boundaries`, `Coverage & churn risk` and `Smells & quality` are now `Usage & boundaries`, `Coverage & churn` and `Code shape`.

  **Same commit, same answer:** `churn-complexity` counts the age of a commit in whole days before HEAD instead of before the run, so its numbers change once and then stay the same for a commit. The new index format makes the next run rebuild the index. Rows also come in the same order after an update and after a rebuild.

  `codemap file` averages coverage over measured functions only, and `codemap context --for` classifies questions about churn as `churn` instead of `refactor-priority`.

- [#672](https://github.com/stainless-code/codemap/pull/672) [`13c5826`](https://github.com/stainless-code/codemap/commit/13c5826f52cb59530aed9c5aaf75f2b7ae94707b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Breaking:** `codemap gate --base <ref>` takes the gates, their limits, the project recipes they use, and all other settings from the merge base instead of the working tree. A pull request can't pass by raising its own limit, removing a gate, or changing the SQL behind it. The answer says what it changes, for example `limit 20 → 50 in this change`, and that the new version counts after the merge. No `config.ts` of the change runs. Without `--base`, the working tree counts as before. MCP, HTTP and the library do the same with `base`.

  - A gate shows `23 found, your limit is 20` instead of `23/20`, in text, Markdown, annotations and SARIF. In annotations it is a line of its own before the findings.
  - New and changed gates are tried without counting: `It counts after the merge: 3 found, limit 0`, or why the gate can't run.
  - `gate --json` has the new key `changes` with `--base`.
  - `--base` refuses a config file or state directory outside of the repository, and an index that Git tracks.
  - A `config.ts` at the merge base can import files of the repository, the modules built into Node, and `@stainless-code/codemap`, but no installed package.
  - The GitHub Action no longer builds the index in a step before the gates.

- [#677](https://github.com/stainless-code/codemap/pull/677) [`2e30def`](https://github.com/stainless-code/codemap/commit/2e30defdb14a2c8396d323403b2a27be2b01f68f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A measured number now comes with its context. For every recipe that measures something, `--position` adds where the number stands in this project, and `--base <ref>` what it was at the merge base:

  ```bash
  codemap query --recipe large-functions --position --base main --changed-since main --json
  ```

  ```json
  [
    {
      "name": "handler",
      "file_path": "src/booking.ts",
      "body_line_count": 240,
      "measured": "body_line_count",
      "position_pct": 99.2,
      "compared_with": "2431 functions outside tests",
      "base_value": 200
    }
  ]
  ```

  - `position_pct` is the share of comparable things with a smaller value, rounded down. Tests and other code are compared apart, and your limits don't change what is compared. With fewer than 20 things it is `null`.
  - `base_value` is `null` when the thing wasn't there. `--base` is refused for recipes that read coverage or Git history, and when the merge base has other settings.
  - MCP and HTTP: `position: true` and `base: "<ref>"` on `query_recipe`.
  - `codemap query --print-sql <id> --position` prints the calculation, ready to run.
  - Your own recipes get both with a `measure:` block in their Markdown file. Each parameter then says `no_limit: <value>` or `changes_value: true`; without one of them the recipe doesn't load.

  It works for `churn-complexity`, `exports-by-coverage`, `fan-in`, `fan-out`, `files-by-coverage`, `files-by-duplicated-tokens`, `files-largest`, `functions-by-cognitive-complexity`, `large-functions` and `symbols-by-crap-score`. Without the flags, nothing changes.

- [#679](https://github.com/stainless-code/codemap/pull/679) [`1816073`](https://github.com/stainless-code/codemap/commit/1816073bd789f3af3a83a4cf36e4851871ea0f5e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Indexing a partial clone (`git clone --filter=...`) no longer downloads the Git history file by file, which took many minutes. It now takes as long as in a full clone and works offline.

  - With `--filter=blob:none`, commit counts, dates and `churn-complexity` are the same as in a full clone, apart from files that Git treats as binary: only a full clone can tell and leave them out. `lines_added` and `lines_removed` in `file_churn` are `null`, because they can't be measured without the old file contents. A query that shows them says so, and a gate that needs them fails instead of passing.
  - With `--filter=tree:0`, no Git history is read, and answers about changes say why.
  - `--base` and `audit` fetch the files of the base commit in one download with `--filter=blob:none` and in two with `--filter=tree:0`, instead of one per file. Without a network they say that the files are missing.
  - `codemap query batch` says on stderr what is not measured, as a single query does.

  To measure the lines, run `git config --unset remote.origin.partialclonefilter`, `git fetch --refetch` and `codemap --full`.

- [#674](https://github.com/stainless-code/codemap/pull/674) [`308eb7a`](https://github.com/stainless-code/codemap/commit/308eb7a3897cb085bccf7eb1ca23a235e48818e6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The lookups of a running server (MCP and HTTP) and `codemap watch` now follow every file that decides where an import leads. They missed a changed path alias when `include` left out `tsconfig.json`, or when the `tsconfig.json` extends a file above the project, as in most monorepos: `impact` went on naming the old importers until another command updated the index. The same goes for `package.json`, `pnpm-workspace.yaml` and a base tsconfig with another name or in an excluded folder.

  The first run after the upgrade rebuilds the index.

### Patch Changes

- [#678](https://github.com/stainless-code/codemap/pull/678) [`20f2f0f`](https://github.com/stainless-code/codemap/commit/20f2f0f52e7292029b2520c73754811cd2220135) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The README links to a new page, [Tenets](https://stainless-code.com/codemap/concepts/tenets). It says what Codemap does and doesn't do, with an example you can run for each rule.

## 0.13.1

### Patch Changes

- [#662](https://github.com/stainless-code/codemap/pull/662) [`c96a3a2`](https://github.com/stainless-code/codemap/commit/c96a3a28abf87452a5fd84fb2974f541150d3d9a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `audit --base` (and gates with `--base`) now work when the project is a folder inside its git repository, such as a package of a monorepo, and resolve imports at the base commit the same way as at head: a tsconfig that extends a file above the project, or an import of a workspace or installed package, no longer looks newly introduced. Paths in the report stay relative to the project folder, a base commit from before the folder existed counts as an empty project, and files whose names carry non-ASCII letters inside a package folder no longer look removed and introduced. Files marked `export-ignore` are part of the base snapshot and `export-subst` keywords are no longer rewritten, so `audit --base HEAD` on a clean work tree reports no differences for such files. Existing audit caches are rebuilt once.

- [#664](https://github.com/stainless-code/codemap/pull/664) [`d7bb31b`](https://github.com/stainless-code/codemap/commit/d7bb31b8c9976b525d41608943f4ac84e1d73598) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Switching branches updates the index instead of rebuilding it. Going back to an earlier commit, or to a branch beside the current one, now only re-indexes the files that differ: 0.3 s instead of 1.1 s in a project of 5,000 files. When many files differ (at least 50, and more than a third of the project), codemap rebuilds the index, because that is faster; a big `git pull` is up to 1.7 times as fast as before.

  Small updates do less work: they no longer start workers for a handful of files, which saves almost a third of the processor work and a fifth of the memory for 20 changed files.

  In the MCP and HTTP servers, answers about the change history now count a commit that was made just before; they could show the old numbers.

- [#664](https://github.com/stainless-code/codemap/pull/664) [`ddcdaea`](https://github.com/stainless-code/codemap/commit/ddcdaea35047117fd183801c81e1c57f7e0bbb71) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A project with a Codemap config file now starts faster. Checking the config used to load zod from many small files in `node_modules`; the schema's zod is now bundled into the build, so there is one file to read instead. On a 300-file project with the built package, `show` with an empty `config.json` drops from 91 ms to 75 ms under Node and from 49 ms to 42 ms under Bun (median of alternating runs); a `.ts` config drops by about the same amount. Without a config file nothing changes. The package grows by about 60 KB compressed. Config checking, error messages and the public types are unchanged. Zod's MIT licence now ships in the package (`dist/third-party-licenses/zod.txt`, written by the build).

- [#662](https://github.com/stainless-code/codemap/pull/662) [`dc4f9b8`](https://github.com/stainless-code/codemap/commit/dc4f9b857fe21cd46e2837fcd03381624a116f34) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `gate` with no gates configured now says so on stderr, names the config files it looked in, and carries the sentence in the JSON answer (`generalWarning`). Exit code and status are unchanged.

- [#664](https://github.com/stainless-code/codemap/pull/664) [`950205f`](https://github.com/stainless-code/codemap/commit/950205f1457c4551e8e19aba5ecac291a8d0628a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Queries with a configured `include` no longer walk the whole project folder on every run. The patterns people write — a folder with `/**`, `/*` or `/<ext>`, extension patterns at any depth, a literal file, and `!` exclusions — are now matched directly against the file list from Git; only other patterns still walk the folder. On a 5,000-file project with `include: ["src/**/*.ts"]`, a query drops from 139 ms to 114 ms and `show` from 138 ms to 113 ms (built package, median of alternating runs); with 300 files the drop is about 8 ms. Without `include`, timings are unchanged.

- [#662](https://github.com/stainless-code/codemap/pull/662) [`c96a3a2`](https://github.com/stainless-code/codemap/commit/c96a3a28abf87452a5fd84fb2974f541150d3d9a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A file in your own recipes folder that can't be loaded no longer stops every other recipe: it is named once on stderr, and only a call of that recipe fails, with the reason in one line. A comment with a glob at the top of your own recipe, such as `-- Files below src/*`, no longer stops every recipe with the error that this one is empty. The MCP and HTTP tool `save_baseline` now says that your own SQL is read-only when it would write to the index, instead of showing the raw SQLite message.

- [#662](https://github.com/stainless-code/codemap/pull/662) [`dc4f9b8`](https://github.com/stainless-code/codemap/commit/dc4f9b857fe21cd46e2837fcd03381624a116f34) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Paths handed to codemap as they come from Git — repository-relative, as `git diff --name-only` prints them — are now understood when the project is a folder inside its repository, such as a package of a monorepo. This covers `affected` (arguments, `--stdin`, and the MCP/HTTP `paths` list, also for deleted and renamed files), `query --changed-since`, gates with `scope: "changed"` (a new folder that is not in git yet counts as changed), `validate`, `--files`, `file` (also with an absolute path), `show`/`snippet`/`impact`/`node --in`, path parameters of recipes, and `apply --diff-input`, which refuses a path that could mean two different files instead of guessing. Paths of sibling packages are ignored; `--files` with only paths outside the project indexes nothing, says so in one sentence, and still exits 0. Commands run from a Git hook give the same answers as outside it.

  Coverage reports are matched the same way: a report whose paths are relative to the repository now lands in a package project, files that are not in the index are counted as `unmatched_files`, and when nothing in a report belongs to the project the result says so instead of reporting success. `ingest-coverage` without an index now says to run `codemap` once first.

  `--group-by owner` now also reads CODEOWNERS at the root of the repository when the project folder has none, matching patterns against repository-relative paths like GitHub: `/apps/github` and `**/logs` include everything below the folder, `docs/*` and `docs/api/` count from the root, `?` stands for one character, and a pattern without owners takes the owner away. The project's own file still wins, and the error when there is none lists every place that was looked at.

- [#662](https://github.com/stainless-code/codemap/pull/662) [`79dd580`](https://github.com/stainless-code/codemap/commit/79dd580692a05a08e9493d1c99d7ba26b1a9b977) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Settings that cannot work now say so instead of silently changing the answer. An `include` pattern that ends with `/` or names an existing folder means everything in that folder; patterns that match no file print one sentence naming them, and gate and `--ci` answers fail instead of passing on an empty index. A `tsconfigPath` that does not exist, is a folder, or is not readable as a tsconfig, a `.ts` config without a default export, and two boundaries or two gates with the same name are config errors naming the setting. A `churn.file` that cannot be loaded warns once per run naming the file and what is used instead, an unknown `churn.since` ref says the ref was not found, and with automatic indexing off, `query` warns when the index is behind the last commit (uncommitted edits are not mentioned).

  The GitHub Action only passes `changed-since` in recipe mode without a raw `command:` and warns in every other case; comment lines in `params` are skipped.

  Bare `codemap` in a folder it cannot write to prints its sentence without a stack trace, `--root` with a missing folder says so, `pr-comment` names the expected input shape, `--files` names each missing project path, and Mermaid/diff formats say when rows carry no edges or edits.

## 0.13.0

### Minor Changes

- [#595](https://github.com/stainless-code/codemap/pull/595) [`e4950e1`](https://github.com/stainless-code/codemap/commit/e4950e1b92a81ebe2301f8afef7be24ccc8b5d2b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Imports now follow `customConditions` from `tsconfig.json`. If a package of your monorepo names its source for such a condition (`"exports": { ".": { "my-source": "./src/index.ts", "default": "./dist/index.js" } }`), imports of it lead to that source instead of a build or nowhere. `affected`, `impact`, `rename` and unused exports use these imports. The setting comes from the tsconfig that includes the importing file, also through `extends` and `references`.

  A file that is added to or deleted from a package linked in `node_modules` now updates the imports of that package without a full rebuild.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#591](https://github.com/stainless-code/codemap/pull/591) [`fd1e558`](https://github.com/stainless-code/codemap/commit/fd1e5581e998d7d1f2117d2281ebbd2c51a5457a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Imports that only a hand-written declaration file answers now lead to it: `import type { X } from "./rules"` with `rules.d.ts`, also as `.d.mts`, `.d.cts`, `./rules.js`, a folder with `index.d.ts`, or through `paths` in `tsconfig.json`. `affected`, `impact`, `rename` and unused exports follow these imports. With another file next to it, such as `rules.ts` or `rules.js`, the import leads to that one, as before.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#631](https://github.com/stainless-code/codemap/pull/631) [`c8193e6`](https://github.com/stainless-code/codemap/commit/c8193e67ca4d5c134c159ccf39e4923ce6a316b0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `circular-imports` lists the cycles that exist at run time and shows how to follow them. Type-only imports and re-exports no longer count: typescript-eslint goes from 230 files to 6, excalidraw from 306 to 15. `--params include_type_only=true` brings them back.

  - Every row has a `path`, the shortest way from the file back to itself: `a.ts -> b.ts -lazy-> a.ts`. The arrow marks lazy imports (`import()`) and type-only imports.
  - `kind` is `static`, or `lazy` when the cycle needs an `import()`, or `type`. Static cycles come first.
  - A gate with `scope: "introduced"` now counts files that were in no cycle before, however the cycles are grouped.
  - In your own SQL, `module_cycles` has the new columns `kind` and `path`. It still holds type-only cycles; `WHERE kind <> 'type'` leaves them out. `exports` has a new column `is_type_only`.

  The page of `high-crap-score` said that type-only imports don't count there. They do, and the page now says so.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#597](https://github.com/stainless-code/codemap/pull/597) [`34509f7`](https://github.com/stainless-code/codemap/commit/34509f7abbadcd62231a95a447118276c33ac4dc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Calls inside a method of an object now belong to that method, not to the function around the object or to `<module>`. In `create() { return { Rule(node) { helper(node) } } }`, `impact helper` names `Rule`, and `trace --from Rule --to helper` finds the path. This also applies to `{ setup: () => {} }`, getters and setters, class fields such as `onClick = () => {}`, `exports.a = function () {}` and `Foo.prototype.bar = function () {}`. A name that is only known at run time (`{ [key]() {} }`) stays with the function around it.

  - `impact` goes on from a method to the function that creates its object (`created_by`), and downwards from that function to the method (`creates`). `trace` follows the link from the function to the method (`via: "creates"`). Such a step counts like a call for `impact --depth` and `trace --max-depth`.
  - `trace` and `call-path` no longer join two functions with one name in one file into one path, and `trace` shows the source of the right one.
  - `impact` lists functions with one name in one file separately, in both directions. Matches downwards have a `line_start` when the function is defined in the file shown.
  - `show`, `snippet` and the recipes for complexity, size and duplicates now know these methods too, so they can list more than before.
  - In your own SQL, `calls` has rows with `provenance = 'creates'`, which are not calls. A filter on `provenance = 'ast'` leaves them out.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`295612d`](https://github.com/stainless-code/codemap/commit/295612d43a43e23c08857fdb19fc51d81b2f96cf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Three fixes for `codemap rename`, also through `apply rename-preview`, MCP and HTTP:

  - A class with a decorator on the line above and no `export` can be renamed, and no longer blocks a rename of others with that name. The same for a name on another line than its `class`, `function` or `enum` keyword.
  - With `--define-in`, a file with several definitions of the name stops the rename and lists them, instead of renaming them all. Pick one with the new `--define-line <line>` (`define_line`), or with `--kind`.
  - Lines with the name in `.vue`, `.svelte` and `.mdx` files are listed in `skipped_uses`. Codemap does not edit these files.

  Symbols have a new column, `name_line`: the line of the name, which `name_column_start` counts on. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`325b2ef`](https://github.com/stainless-code/codemap/commit/325b2ef5c5a6a9aea7bb93d5c3bfe0e921b9c2b2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Calls through `this` and `super` now lead to the method. `codemap impact save --direction up` lists the methods that call `this.save()` or `super.save()`, also when `save` comes from a base class in another file. `trace`, `explore`, `node` and the recipe `find-symbol-references` follow these calls too. A class that overrides the method has its own callers. A call stays without a target when the class is not certain, for example in a `function` with its own `this`, or below a base class from a package.

  Abstract methods and properties are now symbols, so `show`, `symbols` and the recipes can list them.

  `find-symbol-references` also lists calls such as `ns.save()` behind `import * as ns`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`d7ff517`](https://github.com/stainless-code/codemap/commit/d7ff517eeb314f0d793c56038398d403f027161e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Calls on an object now lead to the method when the code names its class or interface. `codemap impact find --direction up` lists `this.users.find()` with `constructor(private users: Users)`, `store.save()` with `const store = new Store()` or a parameter `store: Store`, `Store.create()`, and calls along several fields. `trace`, `explore`, `node` and `find-symbol-references` follow these calls too. On three public projects between 82 and 96 % of the calls to the project's own code now lead to the definition that TypeScript names, up from 32 to 51 % with 0.12.0.

  - A call through an interface leads to the member of the interface. When you ask for a method that implements it, or that overrides a base method, `impact` lists those callers with the edge `called_via_base`, because the call may run another class. `via_base` names the interface or base member.
  - `possible_calls` in the answer of `impact` counts the calls of the same name whose class codemap can't tell, such as values that a function returns. No callers together with `possible_calls` does not mean unused.
  - Members of interfaces are now symbols, so `show`, `symbols` and the recipes can list them.

### Patch Changes

- On Linux, a server or `codemap watch` no longer misses a file that changes while the watcher starts. In a large project that takes seconds, and a change in that time stayed out of the index until the next one. The watcher now counts as active only after it has looked at the whole project once more.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`9398542`](https://github.com/stainless-code/codemap/commit/9398542964ff86a119f16e9124ad6083dad1191b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The `actions` of a recipe now come once per answer instead of in every row. On five recipes in a large repository this made `query --recipe … --json` 42 to 68 % smaller.

  Before:

  ```json
  [
    {
      "name": "a",
      "file_path": "src/a.ts",
      "actions": [{ "type": "flag-caller" }]
    },
    {
      "name": "b",
      "file_path": "src/b.ts",
      "actions": [{ "type": "flag-caller" }]
    }
  ]
  ```

  Now, on stdout, still a plain array:

  ```json
  [
    { "name": "a", "file_path": "src/a.ts" },
    { "name": "b", "file_path": "src/b.ts" }
  ]
  ```

  and once next to it:

  ```
  @codemap/actions [{"type":"flag-caller"}]
  ```

  - **Command line** (`query --recipe`, `affected`): that line is on stderr. A script that joins both streams (`2>&1 | jq`) must keep them apart.
  - **MCP**: a content block after the rows, `@codemap/actions`.
  - **HTTP**: the header `X-Codemap-Actions`, percent-encoded JSON. Above 8 KiB it leaves out the descriptions.
  - **Answers that are an object** (`--group-by`, `--baseline`, `affected --json --with-summary`, each gate of `gate --json`): the key `actions` next to the rows.

  An answer without rows has no actions. A row with its own `actions` column keeps it.

  A command that needs a value from a row names the column: `codemap apply migrate-deprecated --params symbol={{row.name}},replacement=REPLACEMENT --dry-run`. Before, it said `symbol=SYMBOL`.

  `trace`, `explore` and `node` no longer carry actions; these only pointed to snippets that the answer already has. The messages of `gate` in SARIF and annotations, and of `query_recipe` over MCP and HTTP in SARIF, annotations and Code Climate, no longer contain the text of the actions. Over MCP and HTTP this changes the Code Climate fingerprints once. Signal ids and evidence hashes stay the same.

- [#580](https://github.com/stainless-code/codemap/pull/580) [`1b600fa`](https://github.com/stainless-code/codemap/commit/1b600fa0d3a8a5a11d5c656f8727cac039f4651c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` now finds tests that import one of the project's own packages by name when that name leads to a build without a certain source or to a custom `exports` condition. It counts such an import as a dependency on the whole package and marks the tests it adds with `package_fallback`, which names the import (in text output: `whole package: …`). These runs report `terminated_by: "exhausted"` instead of `"unresolved"`, so CI scripts that ran every test on `"unresolved"` now run the list. Not covered: relative imports of build output (`../dist/index.js`). A `package.json` that can't be read now gives a warning and `"unresolved"`. `affected` and `rename` also find own packages when a custom `include` leaves out `package.json`. Without an index, `affected` no longer misses a `require` that `exports` sends to another file than `import`, and a relative import of a folder whose `package.json` names the entry.

- [#636](https://github.com/stainless-code/codemap/pull/636) [`b67f6c6`](https://github.com/stainless-code/codemap/commit/b67f6c6a3782a39c050a7aaece84cfe40a1ea3d6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap trace` and the recipe `call-path` work with SQLite 3.54, which Bun 1.4.5 and newer bring on Linux.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`d50751f`](https://github.com/stainless-code/codemap/commit/d50751f39ec6b99fc308026cd68d005f4b8c5019) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Methods of a class expression (`const A = class { save() {} }`) are now symbols, named after the variable that holds the class, so calls in them are told apart. A method with a quoted name (`"a.b"() {}`) is a symbol too, and `[key]() {}` is no longer listed as `key`. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`ed48bdf`](https://github.com/stainless-code/codemap/commit/ed48bdfa03724240e7166ae4eb35951c32a5d600) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A function in a class field (`save = async () => {}`) is now a `method`, not a `property`: it has parameters, `async`, return type, complexity and nesting, so the complexity and size recipes list it. `rename` still refuses class members, and now calls such a field a method. Fields that hold no function don't change. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#630](https://github.com/stainless-code/codemap/pull/630) [`69cdee6`](https://github.com/stainless-code/codemap/commit/69cdee6188e2bfd19e14e92ec2ede3554625b914) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `nesting_depth` and `cognitive_complexity` now match the code, so their values change.

  - An `else if` adds no nesting level. A flat chain of them has a depth of 1.
  - `cognitive_complexity` follows Sonar's rules: a `switch` counts once instead of once per `case`, a run of the same `&&` or `||` counts once, `??` doesn't count, and `else` and a labelled `break` or `continue` add 1. A function inside another one still has its own score, and recursion isn't counted.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`86202de`](https://github.com/stainless-code/codemap/commit/86202deebe03a6f94f55e5e7a2f90629f5bc90cf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Copied code is no longer hidden. The index now stores every clone group, not only the 500 longest. `clones`, `clone-hotspots` and `duplicates` leave out test files unless you pass `include_tests=true`. When groups are cut, a message says how many there are. `duplicates` starts with the most repeated lines, shows 20 groups of at most 10 places (`group_limit` shows more groups, `duplicate_count` has the real number of places), and leaves out functions under 6 lines (`min_body_lines=2` brings the small ones back).

- [#632](https://github.com/stainless-code/codemap/pull/632) [`5cca27b`](https://github.com/stainless-code/codemap/commit/5cca27b26ff0390881c4e9e5e231da335e05d8f8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `ingest-coverage` now gives each covered line to the function or method that contains it. Before, a callback's parameter or a constant inside the function could take it, and the function showed 0 %.

  - The `coverage` table has one row per function, plus one `<module>` row per file for the code outside functions. Constants, classes and parameters no longer have rows.
  - A function such as `const f = () => {}` that never ran now shows 0 %.
  - The JSON result no longer has `skipped.statements_no_symbol`: nothing is skipped any more.

  Run `ingest-coverage` again to update existing numbers.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`b527bb9`](https://github.com/stainless-code/codemap/commit/b527bb98a5ecb67368c90ba107189d48f77d7cbb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The recipes `unimported-exports` and `untested-and-dead` no longer list code that is loaded with `import()`, for example `const { save } = await import("./save")`, `import("./save").then(…)` or `lazy(() => import("./Page"))`. As with `import * as`, such an import counts for everything that the file exports, except types.

  - `unimported-exports` has a column `used_in_file`. With 1, the file itself uses the name, so only the keyword `export` is extra.
  - Both have a column `is_entry_file`. It is 1 for pages, layouts and routes that a framework finds by their place: Next.js, SvelteKit, Astro, Nuxt server routes, Remix and React Router. These rows come last.
  - When imports of your own packages can't be followed to their source, for example before an install, a message says that the list is unsafe and names the most frequent imports.
  - `path_prefix` limits the list to a folder, and `row_limit` sets its length (-1 for all). When the list is cut, a message names the total.
  - `untested-and-dead` has a column `confidence`: `high` when coverage data says 0 %, `medium` without coverage data, `low` in an entry file.
  - Ignore comments that name `coverage-confirmed-dead` have to name `untested-and-dead` now.

  The command line prints the messages to stderr. MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`de5195a`](https://github.com/stainless-code/codemap/commit/de5195a8d8cbc30a6ed1ae7023a18cb82b7b45ee) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap deprecated` now says how much each deprecated thing is still used: calls, components, types and constants, most used first. `uses` is `0` only when nothing was found (`reason: unused`), and empty or partial when it can't be known: members of classes, interfaces and types (interface and type members are listed now), and names behind an unresolved import, `require()` or `import()`. `--params places=true` lists every use with the function and component around it. Rows no longer carry `evidence_json`, parameters are no longer listed, and there is no 50-row limit. `codemap audit` compares the same list, so save a `deprecated` baseline again. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#630](https://github.com/stainless-code/codemap/pull/630) [`3546c8c`](https://github.com/stainless-code/codemap/commit/3546c8c2c7304f4e70149a107f134936b556daf0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A doc comment now counts only for the declaration right after it. In code without semicolons it also counted for the declarations that followed, and parameters took the comment of their function, so `deprecated-symbols` and `visibility-tags` listed names that were not tagged. A function or method with overloads keeps the comment above its first signature.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`75d1e55`](https://github.com/stainless-code/codemap/commit/75d1e55f64dba48a01d8d23eec419afabdbdfb63) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Every call now has its own row in `calls`; before, repeated calls of one name in one function gave one row. Calls on the result of a call are recorded too, as in `get().then` or `expect().toBe`. So `find-call-sites` lists every place, and a `banned-call` rule reports every call: rules and gates can report more than before. `find-call-sites` also matches the last part of a name (`save` finds `this.save()`) and returns `callee_name`. Queries of your own that count rows of `calls` now count calls, not callers.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`f6c4867`](https://github.com/stainless-code/codemap/commit/f6c48678b0fa98008586b7c435ba612c64f0b91e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap explore` and `codemap node` (also over MCP and HTTP) now list the same callers and callees as `codemap impact`. Before, they matched by name only: for `isUndefined` in nest, 74 callers are left of 735 rows.

  - The answer has a real size limit, and `budget_chars` (`--budget-chars`) now sets it for the whole answer, not just for the source. Without it the limit is 45,000, 30,000 or 18,000 characters, depending on the size of the project. `node handler` in cal.com goes from 1.3 MB to 18 KB.
  - When something is cut, `truncation.message` says how much, for example "80 of 598 callers and callees". `node` can now be cut without source too.
  - Rows use the names of `impact`: `edge` is `called_by`, `calls`, `created_by` or `creates`, no longer `caller`, `callee` or `indirect`. The column `via` is gone. In `explore`, `symbol` says which name a row belongs to.
  - Neighbouring files are listed as files (`depends_on`, `depended_on_by`), at most 20 per direction, no longer as every name that they export.
  - `explore --depth 0` walks without a limit, as in `impact`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`e57be5d`](https://github.com/stainless-code/codemap/commit/e57be5dddec63a7c8ddf7e7150bfac0be45736b8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` and the recipe `high-crap-score` are fast in projects whose files import each other in circles. They now visit every file once. In a project with 36,000 files, the query behind `affected` for a file at the centre takes 0.2 seconds instead of 6.5, with the same answer.

- [#640](https://github.com/stainless-code/codemap/pull/640) [`f45ad45`](https://github.com/stainless-code/codemap/commit/f45ad454c877d12532c799f8ac0ee76477a741be) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - An update after an edit no longer costs more when many files import the edited one. codemap compares what other files can see of the file, that is its exports, classes and types, and resolves only the files that import a changed name. An edit inside a function leaves all others alone. In n8n, an update after editing a file with 959 importers takes 0.9 seconds (0.12.0: 1.7), and in cal.com one after any single file 0.3 seconds (0.12.0: 0.4).

- [#641](https://github.com/stainless-code/codemap/pull/641) [`8a75f90`](https://github.com/stainless-code/codemap/commit/8a75f90e2d4a5d9c162d325a330c79eed1a83b9b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The first index and every full rebuild are faster, and need less memory in five of the seven projects we measured. codemap now stores the parsed files while it parses the next ones, and it reads the Git history at the same time. A first index of cal.com takes 6.6 seconds instead of 10.1 and 1.3 GB of memory instead of 2.1, one of excalidraw 2.7 seconds instead of 3.0, and one of vscode 105 instead of 136. n8n takes 81 seconds instead of 86 and needs 4.4 GB instead of 4.1, and typescript-eslint needs up to 10 % more memory, too. In small projects codemap uses 7 to 19 % more CPU time for it, because more of the work runs at the same time.

- [#639](https://github.com/stainless-code/codemap/pull/639) [`cbdf306`](https://github.com/stainless-code/codemap/commit/cbdf3063a85849e1348b5df67724d53b9ad6f00f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Lookups and server starts are faster.

  - Every command starts faster, because it loads the parser, the resolver and the other large packages only when it needs them. In a small project, `show` and `impact` take about a quarter less time.
  - The MCP server no longer counts and checks the whole project for its instructions. With 36,000 files, the first `show` after a start is answered in half the time.
  - The check for changed files before an answer asks Git and looks at the files at the same time. When something changed, the update no longer repeats that check, and it counts the rows of the index only when you run `codemap` itself.
  - After a commit, `show`, `impact` and queries that don't read `file_churn` no longer go through the Git history first. With 36,000 files, the first query after a commit takes 0.3 seconds instead of 2.6. The next query that reads `file_churn` still sees every commit.

  Two answers are more reliable:

  - A file that is committed while codemap looks for changes is no longer missing from that answer.
  - When the background update of a server fails, the next lookups try again and report the error instead of answering from the old index.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`9c0c562`](https://github.com/stainless-code/codemap/commit/9c0c56234d0c341c4a13cfce3ffca3d917bb107b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - 31 recipes that repeated another recipe or command, or helped nobody, are gone. Their ids are now unknown. Some of the replacements answer a little differently; the table says how.

  | Removed                                          | Use now                                                                                                                |
  | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
  | `find-symbol-definitions`, `find-symbol-by-kind` | `codemap show <name>` or `codemap show --query 'name:X kind:Y'`                                                        |
  | `affected-tests`                                 | `codemap affected`, or the `affected` tool over MCP and HTTP                                                           |
  | `symbol-neighborhood`                            | `codemap impact` for callers and callees, or `codemap node` for them with definitions and source                       |
  | `refactor-risk-ranking`                          | `fan-in`, which now has `coverage_pct` and `--params without_barrels=true`. It sorts by importers, not by a risk score |
  | `fan-out-sample`, `fan-out-sample-json`          | `fan-out`, which now has `sample_targets` (one text, separated by pipes)                                               |
  | `call-resolution-stats`                          | `index-summary`, which now counts calls, those with a known target and the unresolved ones                             |
  | `unresolved-call-sites`                          | SQL on `unresolved_calls`                                                                                              |
  | `calls-including-heuristic`                      | SQL on `calls` where `provenance = 'heuristic'`                                                                        |
  | `find-write-sites`                               | `find-references --params name=x,writes_only=true`                                                                     |
  | `barrel-files`                                   | `find-barrel-files`. For the number of exports: SQL on `exports`, grouped by `file_path`                               |
  | `barrel-chains`                                  | `find-export-sites` for one name, or SQL on `re_export_chains` for all of them                                         |
  | `find-re-exported-bindings`                      | `find-symbol-references`, for one symbol                                                                               |
  | `boundary-violations`                            | `codemap boundaries`, or `rule-violations --params kind=boundary`                                                      |
  | `coverage-confirmed-dead`                        | `untested-and-dead`; its `confidence` column says what `reason` said                                                   |
  | `components-touching-deprecated`                 | `codemap deprecated --params places=true`                                                                              |
  | `text-in-deprecated-functions`                   | No list any more. `codemap deprecated` lists what is deprecated                                                        |
  | `deeply-nested-functions`                        | `high-cognitive-complexity --params min_score=0,min_nesting=4`                                                         |
  | `high-complexity-untested`                       | `high-crap-score --params min_crap=0,min_complexity=10,max_coverage=50`. Without coverage data it uses an estimate     |
  | `find-async-functions`                           | SQL on `symbols` where `is_async = 1`                                                                                  |
  | `find-side-effect-files`, `files-hashes`         | SQL on `files` (`has_side_effects`, `content_hash`)                                                                    |
  | `find-side-effect-imports`                       | SQL on `import_specifiers` where `kind = 'side-effect'`                                                                |
  | `find-throws-jsdoc`                              | SQL on `jsdoc_tags`                                                                                                    |
  | `markers-by-kind`                                | SQL on `markers`, grouped by `kind`                                                                                    |
  | `components-by-hooks`                            | SQL on `components` (`hooks_used`)                                                                                     |
  | `unused-type-members`                            | No list any more. `find-references` with a field name shows where it is used                                           |
  | `add-jsdoc-deprecated`, `deprecated-usages`      | Edit the comment                                                                                                       |
  | `replace-marker-kind`                            | Edit the files, for example with `sed`                                                                                 |
  - `codemap show` and `snippet` now give `name_line`, `name_column_start` and `name_column_end`.
  - `codemap affected` works as before. A project recipe named `affected-tests` no longer changes it, and there is no `--ephemeral` run of it: use `--state-dir` with a folder outside the project to keep the project untouched.
  - Saved baselines and gates that name a removed recipe no longer run.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`5fef8bb`](https://github.com/stainless-code/codemap/commit/5fef8bb7a97c0edfd8fa7fdffc699fd6851d05d0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - - `codemap --files` takes absolute paths of files in the project. Before, it indexed nothing and said nothing. A path outside the project or a folder is now an error, and nothing is indexed.
  - `codemap --files a.ts a.ts` indexes the file once instead of stopping with a database error.
  - Files with an upper-case extension, such as `B.TS`, are in every index. Before, a full index left them out and an update added them. If your own `include` patterns are set, they are matched as written.

- [#589](https://github.com/stainless-code/codemap/pull/589) [`45b8318`](https://github.com/stainless-code/codemap/commit/45b8318c8f30c32ae630c0e05abd6aec59a10a3a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `show`, `snippet`, `impact`, `trace`, `explore`, `node`, `context`, `file`, `symbols` and the `codemap://files` and `codemap://symbols` resources no longer answer from an outdated index. After an edit, a new, a deleted or a renamed file they update the index first, like `query`, on the command line, over MCP and over HTTP. With `autoIndex: false` they still answer from the index as it is, and now say when it is outdated. If another codemap process is building the index, they wait for it, like `query`.

  On the command line the check costs time, because Git has to look at every folder. In cal.com (7,700 files) `show` takes 0.15 seconds instead of 0.08, in n8n (36,000 files) 0.3 to 0.45 instead of 0.1. A server that watches the project (`codemap mcp`, `codemap serve`) answers its own requests without it.

  A first `show` or `snippet` by exact name no longer builds the whole index. It reads only the files that mention the name, which takes seconds instead of minutes on a very large repository.

- [#585](https://github.com/stainless-code/codemap/pull/585) [`a4a3195`](https://github.com/stainless-code/codemap/commit/a4a319585b67e74d8f52608bb99acf070b415dd4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `impact` no longer leaves out callers that share a name, so it can list many more matches than before:

  - Two files with a function `run`, or with top-level calls (`<module>`), are now separate matches. Each is followed only in its own file.
  - With `--in`, or when several files define the name, importers in other files are listed too, also under an import alias or `ns.name()`.
  - Caller matches carry `line_start`, which tells apart two methods with one name in one file.

  `call-path` and `trace` no longer join two functions in different files that share a name into one path.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`a5053aa`](https://github.com/stainless-code/codemap/commit/a5053aa2df1d5dbae5a57680475c7feeed89972d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `export = name` now counts as a default export, so `impact` finds the callers that import it under another name, also through `import * as ns`, `const x = require(…)` and `import x = require(…)`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`c52e1bc`](https://github.com/stainless-code/codemap/commit/c52e1bcd5740c8252f4312f1a56e5fe49d9fa6b3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `impact --direction down` no longer goes on by name from a call to a parameter or a local constant, such as `next()` or `const onSave = props.save; onSave()`. The call is still listed. It goes on when the value can be traced: from `require` or `import()`, from a function or class of that name in the file, for a constant from an import of that name, or from a destructured name that an imported module or only one function has.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`65e2e89`](https://github.com/stainless-code/codemap/commit/65e2e89d6c9094741baf244295ae71479daedd48) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `fts5` and `clones` now do what you would expect:

  - A changed setting in the config takes effect with the next command. Before, a query in a Git repository did not notice a change of `clones` until a file changed.
  - `--with-fts` and `--with-clones` last until that setting changes in the config. Before, the next query threw away the full-text index, and the next update the copied-code index. To turn one off again, set `fts5: false` or `clones: { enabled: false }`, or remove that line if the config says so already.
  - A server that was started before the change follows the index that a later command built, instead of building it back.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`c0e9f4c`](https://github.com/stainless-code/codemap/commit/c0e9f4cbed6ee8fe8631b56f7e1a539e03818dd2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - An index update that is killed halfway now leaves the previous index as it was, like a full rebuild already did. Before, `show`, `impact`, `trace` and queries with `--no-auto-index` could answer from a half-updated index without a word, and the next run had to rebuild everything. Now the next run updates the changed files again.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`65b948d`](https://github.com/stainless-code/codemap/commit/65b948d0c5a6f6e9f38f5ced7293738a4e1a2ad9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `impact`, `node`, `explore`, `trace` and `call-path` no longer take a call of a library function for a call of your function with the same name. With `import { render } from "@testing-library/react"`, a call of `render()` is no caller of your own `render`, whether the library is installed or not. The same goes for names from `require`, also when `const { render } = require(…)` stands on several lines.

  - An import of one of your own packages, or a path that can't be resolved, can still lead to your function, so these callers stay.
  - `impact debounce` still lists who calls `debounce` when your project has no function of that name.
  - A bare call of a parameter, such as `routes()`, is no longer listed as a caller of a method or function `routes` elsewhere.
  - In a test file, `describe()`, `it()`, `expect()`, `beforeEach()` and the like are calls of the test framework, also without an import. They are no callers of a function of yours with that name, unless the project declares the name for all files, for example in a script file or with `declare global`.
  - `untested-and-dead` no longer lets such a call hide your unused function of that name, and `index-summary` doesn't count it among the calls with a target.
  - In your own SQL, `calls.callee_resolution_kind` has the new value `library` (before: `imported`, `same-file` for `require`, or `unresolved` for test globals).

- [#634](https://github.com/stainless-code/codemap/pull/634) [`082f2ff`](https://github.com/stainless-code/codemap/commit/082f2ff00f7bc17d30245b25183a2250f7ce40bd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - - With `autoIndex: false` and no index yet, `query`, `show`, `impact`, `validate` and the other lookups now say that there is no index and name `codemap --full`. Before, they printed `no such table` and left an empty `index.db` behind.
  - When codemap can't write to its folder, for example in a read-only project, it says so and names `--state-dir`, instead of a bare `EACCES`.
  - The same goes for `query --no-auto-index` without an index, also for SQL that reads no table, such as `SELECT 1`.
  - A file that is written all the time no longer makes every lookup in a running server take about a second. After ten seconds of constant changes, lookups stop waiting for that file.
  - `codemap affected` and `--changed-since` no longer write to `.git/index`. `git status` used to store new file times there.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`a2c194c`](https://github.com/stainless-code/codemap/commit/a2c194cba18bc7e161f3b4e0f5abe4db04f225a7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The column range of a declared name now stops after the name. It used to include `?`, `!` and the type annotation (`name_column_end` in `symbols`, `column_end` in `references` and `function_params`), so editing the ranges of `find-references` also removed the type.

- [#629](https://github.com/stainless-code/codemap/pull/629) [`03ed359`](https://github.com/stainless-code/codemap/commit/03ed359d23577acb1baf6972e6950a3b8a3c0eb9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `%` in `name:` is now a wildcard in `show` and `snippet`: `name:%Scene%`, `name:Scene%` and `name:%Scene` find names, where before they found nothing. `_` is an ordinary character, so a lone `name:my_scene` is now an exact lookup like any other name, not a search for names that contain it.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`9ebaff9`](https://github.com/stainless-code/codemap/commit/9ebaff97feba61252d9c18b5c7fd1fb46a845b7b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Four new recipes. `public-api` lists what a file or a package of the project exports, through every re-export. `package-usage` lists the libraries you use, or the names you take from one. `importers-of-file` lists who imports a file. `copies-of-file` lists where else its code is (needs copied-code detection).

- [#628](https://github.com/stainless-code/codemap/pull/628) [`e77554e`](https://github.com/stainless-code/codemap/commit/e77554e0330eae6dc3e533d1a768477b0b73eeb9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Second names are gone; use the one that stays:

  - `query --recipes-json` → `recipes --json`
  - `CODEMAP_NO_WATCH=1` → `CODEMAP_WATCH=0`
  - `CODEMAP_FORCE_WATCH=1` → `CODEMAP_WATCH=1`
  - `CODEMAP_TEST_BENCH` → `CODEMAP_ROOT`
  - `skipped_unindexed` (`ingest-churn` output) → `preserved_unindexed`
  - `hubs` (`context` output) → `start_here.hub_leaders`, which lists at most 5 files; `query --recipe fan-in` lists 15

- [#634](https://github.com/stainless-code/codemap/pull/634) [`86f6497`](https://github.com/stainless-code/codemap/commit/86f6497cce025a071486971e6030e229e5f03d5f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `rule-violations` now reports all rules of the config: `boundaries`, banned imports and banned calls. The `boundaries` option of the config stays as it is.

  - A boundary now has a row for every import that breaks it, with `line` and `message`. SARIF, annotations and Code Climate point to that line instead of line 1.
  - Banned imports are also found in `import("…")`. The new column `matched_via` says `import`, `re-export` or `lazy`.
  - `// codemap-ignore-next-line rule-violations` and `// codemap-ignore-file rule-violations` work for boundaries too.
  - The parameter `kind` asks for one kind of rule: `boundary`, `banned-import` or `banned-call`.
  - When no rule of that kind is configured, a message says so, and a gate or `--ci` fails.

  Coming from `boundary-violations`: the imported file is in `matched_value` (before: `to_path`), and `matched_via` replaces `dependency_kind`. The globs of the rule are in `message` and `evidence_json`. A gate on `rule-violations` that you already have now reports boundaries as well; give it the parameter `kind` to keep it to one kind of rule, one gate for each kind.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`8b22086`](https://github.com/stainless-code/codemap/commit/8b220866b47b55cad05f769b76fe55225f886b73) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - In a monorepo, imports of your own packages by name now lead to their source, also when nothing is installed: `@me/lib`, `@me/lib/util`, or a hand-written `@me/lib/Calendar`. Codemap finds the packages through `workspaces` in `package.json` or `pnpm-workspace.yaml` and follows `exports`, `main`, `module` and `types`. `affected`, `impact`, `rename` and unused exports use these imports.

  When a package names a file that only a build writes, such as `dist/util.js`, the import leads to the source that `outDir` and `rootDir` in its tsconfig files give, or to the one file with the same name (`src/util.ts`). Without a certain source and without the build, it now counts as unresolved instead of external. The share of resolved imports that an index run prints can therefore go down.

  A copy from npm still counts as external: when it is installed, or when a `package.json` asks for a version that your package doesn't have. An index update notices when such a copy is installed or removed.

  `--group-by package` now also understands `**` and `!` in the workspace folders.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#575](https://github.com/stainless-code/codemap/pull/575) [`778f069`](https://github.com/stainless-code/codemap/commit/778f069a75765f0ed0a2a6f898dd1b36571f34e2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap --performance` now also prints the peak memory of each phase, and its phases add up to the whole run: resolving calls, summary counts, publishing the index and "other" have their own lines. The memory includes worker threads. Child processes are included where the system has a usable `ps`, as on macOS and most Linux systems; elsewhere, for example on Windows, only the main process is counted.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`08fdd7a`](https://github.com/stainless-code/codemap/commit/08fdd7aa43862a3f1822ab98328d5f6abeb9b4f1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `--performance` uses less CPU to measure memory. It reads codemap’s own memory every 100 ms and asks about child processes every 500 ms.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`98c533e`](https://github.com/stainless-code/codemap/commit/98c533e00afe9b3990a3ccfef4bbc66451e48523) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A project with a pinned codemap version no longer fails on its first run when Windows still holds a file of the download.

- [#632](https://github.com/stainless-code/codemap/pull/632) [`c0d616a`](https://github.com/stainless-code/codemap/commit/c0d616a4537f8a00f6fa9829ec7ff30a1bb93fa1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Faster on big repositories, with the same results. The numbers are from one with 19,000 files:

  - `codemap rename` and the recipe `rename-preview` no longer read every import and every resolved reference. For 200 random names the recipe took up to 43 seconds and now at most 0.2 seconds, half of them under 3 milliseconds. A name that thousands of files import (`URI`) did not finish within minutes and now takes about a second.
  - The recipe `type-descendants` for a very common base class takes 0.6 seconds instead of 15.
  - Resolving `extends` and `implements` while indexing takes a quarter of the time: 2 instead of 8 seconds of a full index.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`a70710c`](https://github.com/stainless-code/codemap/commit/a70710cbeb8f15388876a00681f7ac4bb176ac8f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Writes to a property now count as writes: `this.ready = true`, `ref.value++`, `delete o.x`, `({ a: this.x } = o)`. In `a.b.c = 1`, only `c` is written. The variable of `for (const x of list)` and `for (const x in o)` is now in the index as a write, too.

  `find-references` has a new parameter `writes_only=true` that lists only the writes.

  In your own SQL on `references`, a property that is only assigned now has `is_write = 1` instead of `0`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`461ff2d`](https://github.com/stainless-code/codemap/commit/461ff2d728918210850ad3bd4b2cd5b2097487a1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - An import with a query, such as `./icon.svg?raw` or `./worker?worker`, now leads to the file. `unimported-exports` and `untested-and-dead` say when the list is unsafe because the project has `.vue`, `.svelte`, `.astro` or `.mdx` files whose imports codemap does not read, and `instrumentation.ts` and `instrumentation-client.ts` of Next.js count as entry files.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`ecb1e3b`](https://github.com/stainless-code/codemap/commit/ecb1e3b068d7d5aea920305562c0869e306026b4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fixes for seven recipes:

  - `find-skipped-tests` also finds `skipIf`, `runIf`, `fixme`, `test.describe.skip`, `it.concurrent.skip`, `xit`, `xtest`, `xdescribe`, and, in test files, tests whose title isn't a string. `skipIf` and `runIf` have the new status `conditional` (column `test_suites.is_conditional`).
  - `find-swallowed-errors` also finds an empty `catch` (column `try_catch.catch_is_empty`).
  - `find-await-in-loop` no longer lists an `await` in a callback or other function inside a loop, or in the list of `for … of await x`.
  - `files-largest` lists code files only, without Yarn's `.yarn/` folder.
  - `worst-covered-exports` leaves out tests and files that the coverage report doesn't contain. Without coverage it now lists nothing.
  - `large-functions` has the parameters `min_lines` and `path_prefix`.
  - `visibility-tags` has the parameters `visibility` and `path_prefix`.

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#631](https://github.com/stainless-code/codemap/pull/631) [`5e7c1c9`](https://github.com/stainless-code/codemap/commit/5e7c1c9a4dcf5cd3a12932b665a942b66b59e924) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Recipes that find things give better answers:

  - JSX tags keep their name as written. `<Sidebar.Tab>` is `Sidebar.Tab` (it was `Tab`), and `<motion.div>` is no longer a `div`. This changes `find-jsx-usages`, `migrate-jsx-prop` and `jsx_elements.component_name`.
  - `find-decorator-usage` also lists parameter decorators such as `@Body()`, shows `target_name` and `args_text`, and takes a `name`. A decorator written `@a.b` is listed as `b`, as `@a.b()` already was.
  - `find-import-sites` takes a `module`: the specifier as written, or the target file.
  - `find-export-sites` finds default and renamed exports by their local name too, lists the `export *` statements that pass a name on, and shows where a re-export ends (`to_file`, `to_name`, `truncated`). On a project without an index it now builds the full index.
  - `find-by-param-type` finds a type inside a longer one (`AppState` also matches `AppState | null`) and shows `type_text`. `function_params.type_text` is now the annotation as written; function types, object types and literal types were left out before.
  - `type-descendants` with `file_path` lists descendants in other files too. It also lists types whose base of that name could not be resolved (`unresolved_base`).

  An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#626](https://github.com/stainless-code/codemap/pull/626) [`800472b`](https://github.com/stainless-code/codemap/commit/800472b40d1b3f3eab5cda2a6bf4d95af8068bac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init` no longer installs Git hooks, and `--git-hooks` and `--no-git-hooks` are gone: queries update an outdated index themselves (unless `autoIndex` is `false`). To remove installed hooks, delete the lines from `# CODEMAP_HOOK_BEGIN` to `# CODEMAP_HOOK_END` in `post-commit`, `post-merge` and `post-checkout` (in the folder `git rev-parse --git-path hooks` prints, or in `.husky/` with Husky).

- [#634](https://github.com/stainless-code/codemap/pull/634) [`53e3d34`](https://github.com/stainless-code/codemap/commit/53e3d341101f98448d9fb754828d864385a54403) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `rename --define-in` tells the variables of `for (let …)` loops apart, and no longer renames other loops with the one you mean. With `--define-line` alone, both halves of a merged declaration (`const Foo` and `type Foo`) are checked before anything is written. A variable of a block is no longer refused because a file that imports the exported one already has the new name. A file that only `export {}` makes a module counts as a module.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`892a4c4`](https://github.com/stainless-code/codemap/commit/892a4c4c55485a14ae09b0b92940c3fb787a158c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Codemap now says when an answer is empty because something is off or missing, and how to get it:

  - copied-code detection (`clones`) or full-text search (`fts5`) is off
  - no coverage data is loaded, or the index has no Git history
  - a recipe asks about exports, and files export with `module.exports` or `exports.name`, which Codemap can't read. The message names some of them.

  This works for recipes and for your own SQL. The command line prints the message to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`. The rows and the JSON stay as they were.

  `codemap gate` now fails with this message, whatever the `level` of the gate, and `codemap query … --ci` exits with 1. Before, such a check passed. For exports they fail only when more files use CommonJS exports than ES exports. `untested-and-dead` and `high-crap-score` still work without coverage data.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`31ee64f`](https://github.com/stainless-code/codemap/commit/31ee64f99f417d6b5242efc1b397ead721d2765d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `scopes.line_start` and `line_end` are filled in. Most arrow functions and methods, and every `for`, `catch`, interface and type alias scope, had 0 in both.

- [#593](https://github.com/stainless-code/codemap/pull/593) [`8f24bb1`](https://github.com/stainless-code/codemap/commit/8f24bb1125218b357aefd028c1fb80ce13b46621) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A running server no longer remembers whether a file exists from one index update to the next. After a branch switch that changed `.gitignore` or many files, or after a build into an ignored folder, the next edit of an importing file could lose the link to the file it imports. `affected` and `impact` then missed it until that file was indexed again.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`c071d9d`](https://github.com/stainless-code/codemap/commit/c071d9d6ec648f4e2be6a27bc1d274c51133702c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Bundled tool files and minified code are no longer indexed: `.yarn/releases/`, `.pnp.*`, `*.min.js`, `*.min.css`, and JS or CSS files with very long lines. In a repository that commits Yarn, they filled most of the complexity and copied-code lists. An existing index loses them with the next run. To index them again, set `skipBundledFiles: false` in the config.

- [#629](https://github.com/stainless-code/codemap/pull/629) [`def5c1d`](https://github.com/stainless-code/codemap/commit/def5c1dd3dd64d6ae74b89cc375ca37622752210) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - 17 database indexes that no command and hardly any recipe used are gone. The index file is 9 to 14 % smaller than in 0.12.0 in six of seven projects that we measured (vscode: 5.6 instead of 6.5 GB), although it now stores up to 1.9 times as many calls. All tables, columns and results stay the same.

  Your own SQL can get slower on a very big repository when it filters or groups the table `references` by `kind`. On vscode, counting the kinds takes 1.7 instead of 0.3 seconds, and listing the most used type names 6.7 instead of 0.3 seconds.

- [#596](https://github.com/stainless-code/codemap/pull/596) [`b772ba2`](https://github.com/stainless-code/codemap/commit/b772ba22466072c5c4aaa8a54d609063117653f2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - After a `codemap audit --base` or a pinned-version download stopped with Ctrl-C, the next one that builds a new copy or downloads now removes what it left behind: the unfinished copy under `.codemap/audit-cache/` or the download folder in the cache.

- [#578](https://github.com/stainless-code/codemap/pull/578) [`28a1163`](https://github.com/stainless-code/codemap/commit/28a1163edf6731ddcaa4b4c0354733b3686d88e1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - While `serve`, `mcp` or `watch` watches a project, new files now get into the index by the same rules as a full index:

  - Files that `.gitignore` excludes stay out. Tracked files stay in. A change to a `.gitignore` or `.git/info/exclude` takes effect while the watcher runs.
  - `include` in your config applies. With the default, the watcher now also picks up documents, data files and shell scripts.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`d6af6e7`](https://github.com/stainless-code/codemap/commit/d6af6e773b709a4c7b71de8cdc79b35154840b7e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A variable or class field that holds a function in `memo`, `forwardRef`, `observer`, `useCallback`, `useEvent`, `useStableCallback`, `debounce` or `throttle` (also as `React.memo`, also nested) now owns that function: calls in it are the variable's calls, the variable is a `function` with parameters and complexity, and a wrapped React component is listed in `components`. A function passed to any other call still belongs to the code around it. An existing index rebuilds once; with `autoIndex: false`, run `codemap --full`.

- [#634](https://github.com/stainless-code/codemap/pull/634) [`bc21ddc`](https://github.com/stainless-code/codemap/commit/bc21ddc54aab7a4e87ed8614f2c1b80a46e77a37) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - - `stale-imports` also handles imports over several lines.
  - `stale-imports` keeps `React` (or your JSX factory) in a file with JSX, unless a tsconfig or a pragma says the JSX is compiled the automatic way.
  - `stale-imports` no longer removes a name that a `{@link}` uses; the new column `link_only_names` names it.
  - `migrate-deprecated` refuses a replacement that the imported module doesn't export.
  - `migrate-import-source` also changes `export … from`.

## 0.12.0

### Minor Changes

- [#368](https://github.com/stainless-code/codemap/pull/368) [`bbd2066`](https://github.com/stainless-code/codemap/commit/bbd2066a676ef0eb1cf6778d228b6b7b7b892351) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Run configured gates in GitHub Actions with `mode: gate`. The Action compares against the pull request base, uploads SARIF to Code Scanning, and fails on error-level violations. Set `fail-on: warning` to also block merges on warnings.

- [#422](https://github.com/stainless-code/codemap/pull/422) [`a008aee`](https://github.com/stainless-code/codemap/commit/a008aee237a97117707ead708ee072c55c20c8f3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add two read-only MCP tools (also on `POST /tool/…`): `decision_surface` builds a decision surface inline — the same document `codemap query --surface` writes — from a recipe or ad-hoc SQL, with no file involved; `verify` checks citations against it and returns the same report `codemap verify --json` prints. Cite findings by `signal_id` and check them with `verify` before posting: `valid` means the row and its evidence are unchanged, `stale` means the cited code changed, and `unknown` means the id was invented or the row is gone. Bad input returns a clear client error (a malformed surface, `sql` with `params`, or no `cite`/`text`) rather than a server error. Over HTTP, `verify` requests allow up to 16 MiB (other tools cap at 1 MiB), so most surfaces made over HTTP can be checked over HTTP.

- [#394](https://github.com/stainless-code/codemap/pull/394) [`7f12b0c`](https://github.com/stainless-code/codemap/commit/7f12b0c2a07d730e75fcda632de8580f47023cb6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap query --ephemeral` answers from an in-memory index and writes nothing: no `<state-dir>/index.db`, no WAL/SHM sidecars, no `index.lock`, no `audit-cache/`, no `.gitignore` or `config.json` reconciliation, no baselines, no recipe recency. The project is indexed in full into memory on the existing database-open path — same schema, pragmas, FTS toggle, churn, and recipes — so rows match a normal run for everything the index pipeline rebuilds from source and git history. They do not match an existing persistent index for data ingested out of band — an ephemeral run neither reads nor writes that index, so rows written by `codemap ingest-churn` / `codemap ingest-coverage` are absent and the recipes that read them come back empty. Ad-hoc SQL, `--recipe`, `--format`, `--summary`, `--group-by`, and `--changed-since` all work, and every argument is validated before the index is built; flags that persist state or never open a database (`--save-baseline` / `--baseline` / `--baselines` / `--drop-baseline`, `--print-plan` / `--print-sql` / `--recipes-json`) and `--no-auto-index` are refused. The programmatic API mirrors it with `createCodemap({ ephemeral: true })`, where `queryAsync` builds the in-memory index on first use, every ephemeral operation (`queryAsync`, `index()`, `gate()`, `close()`, and the CLI's own run) is serialized through one process-wide queue so exactly one touches the in-memory database at a time and callers see complete indexes rather than half-built ones, a failed rebuild leaves the handle unbuilt so the next query rebuilds, `databasePath` reads `":memory:"`, and `close()` discards it — queued behind any run in flight, so an `index()` already running finishes instead of dying with `database is closed`. Ephemeral is process-wide and chosen at init, so the mode never changes inside a process: a later `createCodemap()` without `ephemeral: true` throws, a persistent process cannot enter ephemeral mode, and an ephemeral process that asks for a different root is refused. Base-scoped work is refused too, because it caches the base under `<state-dir>/`: `codemap gate --base` (or `Codemap#gate({ base })`) with an `introduced`-scoped gate and `audit --base` throw instead of writing an audit cache.

- [#385](https://github.com/stainless-code/codemap/pull/385) [`93722c2`](https://github.com/stainless-code/codemap/commit/93722c260d25bd965824ca84f03e1120f350c240) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Heuristic call synthesis now connects EventEmitter handlers. With `synthesis.heuristicCalls` enabled, `.on` / `.addListener` / `.once` / `.prependListener` registrations are linked to matching `.emit` calls when the receiver and event name are statically known (string literal or `const` visible from the call site's scope), so `calls-including-heuristic` surfaces dispatch edges that static call resolution cannot see.

  Receivers match by binding, not by text: same-file joins use a scope-qualified identity, so `this.events` in two classes or a local `emitter` in two functions stay distinct while nested closures over one declaration match. Across files the receiver must be the same imported binding of a module-level export — named, aliased, default-exported, or exported through `export { local as bus }` — and a shadowing parameter or local never matches. Registration handlers must bind, in the registration's lexical scope, to a function-like declaration or import — a constructor parameter binds only inside the constructor body, never in a sibling method; identifier handlers registered at module scope are included, while inline handlers registered at module scope and self-loops are not synthesized; inline handlers inside unnamed callbacks attribute to the enclosing named caller. Scoped re-runs rebuild every heuristic edge of each affected emitting file, so an incremental index keeps the same edges as a full build.

  Dynamic event names, member-expression handlers, `removeAllListeners` / `off`, and member-path receivers across files are not synthesized.

- [#363](https://github.com/stainless-code/codemap/pull/363) [`a408522`](https://github.com/stainless-code/codemap/commit/a408522d315d57998469fcc47c484734095f6bfa) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Run `codemap gate --format sarif` to report failed gates with their configured levels in SARIF. Use `--format annotations` for GitHub Actions annotations or `--format markdown` for a PR summary that lists failed gates first.

- [#360](https://github.com/stainless-code/codemap/pull/360) [`2bc0db5`](https://github.com/stainless-code/codemap/commit/2bc0db5a4539866e68c44c13e9a3c3937915093f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Use `codemap gate --base <ref>` to apply thresholds to newly introduced findings or to findings in changed files. Both scopes compare against the merge base with HEAD. Default row keys ignore integer `id` and `*_id` values so reindexing can reassign those IDs without introducing findings.

- [#363](https://github.com/stainless-code/codemap/pull/363) [`a408522`](https://github.com/stainless-code/codemap/commit/a408522d315d57998469fcc47c484734095f6bfa) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Evaluate configured gates with the read-only MCP `gate` tool, `POST /tool/gate`, or `codemap.gate()`. All three return the CLI JSON verdict and accept SARIF, GitHub annotations, and PR markdown.

- [#356](https://github.com/stainless-code/codemap/pull/356) [`97f764d`](https://github.com/stainless-code/codemap/commit/97f764defe0125e6b1260ec45066d836c3804727) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Resolved dynamic `import()` now creates a `dependencies` edge, so `affected`, `impact --via dependencies`, `fan-in` / `fan-out`, cycle detection and boundary rules follow lazy imports. Edges are distinguishable via the new `dependencies.kind` column (`static` / `dynamic`); static edges win when a pair is both statically and dynamically imported. Schema version bumps to 41 (existing indexes rebuild on next run) because the column cannot land through `CREATE TABLE IF NOT EXISTS`. The `fan-in` / `fan-out` docs now state exactly what the table aggregates.

- [#392](https://github.com/stainless-code/codemap/pull/392) [`aa8a472`](https://github.com/stainless-code/codemap/commit/aa8a47256785c60a358eabb886430786f02a115d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Index TypeScript namespaces and their members. Use `codemap show` to distinguish namespace members from same-named top-level declarations, including the base a `class` / `interface` inside a namespace or a global augmentation actually inherits from.

  **Breaking:** the root name of an `interface … extends` or a `class … implements` moves from `references.kind = 'value'` to `references.kind = 'type'`, because that heritage root is a type-space operand. A class `extends` root keeps `kind = 'value'`, so `class Dog extends Mammal implements Pet` records `Mammal` as `value` and `Pet` as `type`. The schema change in this release needs no migration step: an older index rebuilds itself once the indexer opens it (`codemap`, incremental or `--full`, and the `codemap audit` prelude). Query commands (`codemap show`, `codemap query`) read the old rows until then, and `ingest-churn` is the exception — it rejects an index written by an older build and leaves its rows untouched. `codemap --full` is the one step that brings an older index up to date for both: run it before retrying `ingest-churn`, or before a query when you need the corrected reference kinds now. Saved queries that filter heritage references with `kind = 'value'` need `kind = 'type'` for interface extends and class implements, and keep `kind = 'value'` for a class extends root; `typeof` operands, including `typeof import("pkg").X`, stay `value`. The bundled recipes are unaffected: the two that filter `references.kind IN ('value', 'jsx')` (`untested-and-dead`, `coverage-confirmed-dead`) only ask about function usage.

- [#359](https://github.com/stainless-code/codemap/pull/359) [`8daccb5`](https://github.com/stainless-code/codemap/commit/8daccb50725f4ca78f3c9d648cb845c0ed124ec2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Record syntax errors in the queryable `parse_errors` table, warn with affected paths during indexing, and expose the file count as `index_freshness.parse_error_files` in context and freshness responses.

- [#386](https://github.com/stainless-code/codemap/pull/386) [`1344ba6`](https://github.com/stainless-code/codemap/commit/1344ba615ea9ea04cfe1ff13cf6dfbb320aac466) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Queries and recipes build a missing index or refresh stale files before returning results. Set `autoIndex: false` in config or pass `codemap query --no-auto-index` to read the existing index. CLI stdout and HTTP bodies keep their array shape. The CLI reports indexing on stderr, HTTP uses the `X-Codemap-Auto-Indexed` header, and MCP uses a separate freshness content block for array results. Library callers can use `queryAsync()` for automatic refreshes.

- [#377](https://github.com/stainless-code/codemap/pull/377) [`2a08323`](https://github.com/stainless-code/codemap/commit/2a0832349c34c230a065532388fd000d903e28f8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap recipes [<term>]` to browse bundled and project recipes by category or search their IDs and descriptions. Search results show parameters and example commands. The JSON catalog, also available through MCP and HTTP, includes categories and examples. Unknown recipe errors suggest close IDs and point to the search command.

- [#468](https://github.com/stainless-code/codemap/pull/468) [`8c2bf07`](https://github.com/stainless-code/codemap/commit/8c2bf07b02e1e57b2bd652b1ba7647e870106626) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `rename-preview` now separates optional member access from an optional call. `L?.fn()`, `L.fn?.()` and `L?.fn?.()` rename the member, and `L .fn?.()` no longer stops the whole rename with `line content drifted`. That spelling and `L!.fn?.()` are not renamed; change them by hand. `codemap apply` refuses a row whose `column_start` is present but not a non-negative integer with an `invalid column_start` conflict instead of editing the leftmost occurrence. Existing indexes rebuild once on upgrade.

- [#473](https://github.com/stainless-code/codemap/pull/473) [`6427061`](https://github.com/stainless-code/codemap/commit/6427061977b4a09c992563b12a3c1a106308b37b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap rename` and `codemap apply rename-preview` now rename every optional member use of a namespace import, including repeated `L?.fn()` calls in one function and `L?.fn` without a call. Possible uses they leave alone (`L!.fn`, `L .fn`, `wrap(L).fn`) are listed by file and line, as `skipped_uses` with `--json`, MCP and HTTP. The exit code does not change. An existing index rebuilds once.

- [#561](https://github.com/stainless-code/codemap/pull/561) [`5324a51`](https://github.com/stainless-code/codemap/commit/5324a51040aba6a2ab35578ad0d374baab5b26e8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap rename` no longer writes these wrong edits:

  - `{ size }` becomes `{ size: count }`, and `const { size } = o` becomes `const { size: count } = o`. The key was lost before.
  - On a barrel line only the whole name is replaced. `export { fnCore, fn }` no longer turns into `export { goCore, fn }`.
  - A default import keeps the name the importing file gave it.
  - Enum members, class members, type parameters and calls to a package function with the same name stay as they are.
  - `--kind` that matches nothing changes nothing.

  Loop variables, and a name that one file imports and exports, can now be renamed.

  The `references` table changes a little, so `find-references` does too:

  - No longer listed, because they are not uses: labels, `import.meta` and `new.target`, import attribute keys, tuple labels, names of abstract members and accessors, and the declaration of a type parameter.
  - New: the `Panel` in `<UI.Panel>`, as `kind = 'member'`.
  - A name that only looks like an outer symbol (a parameter of a function type, an enum member, the name of a function expression) is still listed, but `find-symbol-references` no longer links it to that symbol.
  - Two kinds of use are now linked to their symbol: a namespace used in a type (`Api.Item`), and an outer name inside a class that has a member with the same name.

  An existing index rebuilds once.

- [#355](https://github.com/stainless-code/codemap/pull/355) [`8255aa3`](https://github.com/stainless-code/codemap/commit/8255aa3c7c674807cc684f1105d4cc1cfab292e1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Report import resolution coverage at the end of indexing and in `codemap context` / `index_freshness`: resolved, external, and unresolved counts plus the top unresolved specifiers. When `impact`, `affected`, or `trace` return empty on an index where most local imports fail to resolve, the result carries a warning naming the unresolved ratio instead of looking like a clean graph.

- [#390](https://github.com/stainless-code/codemap/pull/390) [`cfed4bd`](https://github.com/stainless-code/codemap/commit/cfed4bdb3672668fc177c6a5c9192aed2cc9341f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Config rule packs: `rules` declares banned imports and banned calls, and the new bundled `rule-violations` recipe surfaces every match with `file_path`, `line`, `rule_name`, `kind`, and the matched value so gates, SARIF, and agents can consume it.

  `kind: "banned-import"` matches a module specifier or its resolved path against `source`, including barrel re-exports (`export … from`, `export * from`); `kind: "banned-call"` matches a call's callee name against `callee`. The optional `from` glob scopes either kind to specific files, and `message` is echoed on every matching row. Patterns use SQLite `GLOB`, so an exact string matches exactly and `*` / `?` / `[abc]` add glob semantics. Rows are predicates, not verdicts, and `// codemap-ignore-{next-line,file} rule-violations` suppresses them like any other recipe. Editing `rules` alone is enough to refresh the tables on the next auto-indexing query. An index built before this version gains the rule tables on its next ordinary index pass — no `--full` needed.

- [#418](https://github.com/stainless-code/codemap/pull/418) [`8ac3967`](https://github.com/stainless-code/codemap/commit/8ac39671e09dff4fad3a352c7f8cb7ede7d56b3a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `rule-violations` report a wrapped `export { … } from "banned"` once, anchored on the `export` line, instead of once per exported name — and a `codemap-ignore-next-line` above `export {` now suppresses the whole statement. Re-export rows carry the new `exports.statement_line_start` column, so an index built before it is rebuilt with `codemap --full`. Migration: a `codemap-ignore-next-line rule-violations` that previously silenced one re-exported name now silences the whole `export { … } from` statement on the following lines — no rule or config change is needed.

  CSS `@import` rows record their real line instead of `0`, so SARIF and codeclimate can place a banned stylesheet import. The new public `CssImportRow` type (exported from the package entrypoint) and the `ParsedFile.cssImports` field carry those rows (source + 1-based line), while `cssImportSources` keeps its `string[]` shape; adapters returning only `cssImportSources` still create import rows, placed at the documented default line `1` until they supply `cssImports`. CSS class, keyframe and custom-property rows are 1-based too instead of one line early or `0`, and custom properties record their real declaration line instead of line `1`. Each `@import` is emitted exactly once at its real line, including when several imports share one line or one is nested in a `@layer` block. GLOB rules remain unoptimised.

- [#358](https://github.com/stainless-code/codemap/pull/358) [`91a3631`](https://github.com/stainless-code/codemap/commit/91a363132c4cded7ab47e0001da700103210c1b3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap query --json --with-row-keys` for stable identities on SQL and recipe rows. Keys ignore line and column positions by default. Recipes can declare their own identity columns.

- [#358](https://github.com/stainless-code/codemap/pull/358) [`91a3631`](https://github.com/stainless-code/codemap/commit/91a363132c4cded7ab47e0001da700103210c1b3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap gate` to evaluate configured recipe and SQL thresholds. Use `--list` to inspect gate sources or `--json` to read counts, verdicts, and rows. Exceeding an error-level threshold makes the command exit with code 1.

### Patch Changes

- [#348](https://github.com/stainless-code/codemap/pull/348) [`d58ee74`](https://github.com/stainless-code/codemap/commit/d58ee748a52c4e0f6879b9032735a57fe982a96f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - GitHub Action: pass every input through `env:` and build the codemap argv as a bash array. `params`, `baseline`, `state-dir`, and the other inputs now reach the CLI verbatim — spaces and shell metacharacters included — instead of being word-split or glob-expanded. The `command` escape hatch keeps its whitespace splitting and is never shell-evaluated.

- [#538](https://github.com/stainless-code/codemap/pull/538) [`53659d4`](https://github.com/stainless-code/codemap/commit/53659d4f3d5532a944a3884aa26eb51228a57696) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The GitHub Action now honours the project version pin: `version` input wins, then `<state-dir>/version` (respecting `working-directory` and `state-dir`), then installed/declared/latest. The pin lookup uses the Action's `working-directory` and `state-dir` input; a `command: --root <dir>` (or `--state-dir`) does not move it, and the started codemap ignores that folder's pin too. `agents init --mcp` never freezes the pin into generated config. The step log says which source won and why, including `declared (Yarn PnP)` for Yarn PnP projects; invalid pins fail with the file name and value. The Action sets `CODEMAP_PIN_RESOLVED=1` on both codemap steps for every source, so the started codemap does not re-read the pin, download the pinned archive again, or switch back after a different `version` input. Pinned-version cache entries are separated by OS and CPU (`~/.cache/codemap/versions/<os>-<arch>/<version>`), and the launcher documents the cache location without pruning old versions. Download failures name the fetch cause (including the first inner cause of an `AggregateError`); network failures and timeouts name the proxy setting and explain `NODE_USE_ENV_PROXY=1` on Node 22.21+/standalone Node 24, while HTTP responses, `NODE_USE_ENV_PROXY` already set, `NO_PROXY` matches, and `ALL_PROXY` alone do not get that hint; the message also points to npm or extracting the release archive into the cache directory. The resolver, the Action's `.mjs` copy and the CLI launcher share one state-dir/pin rule.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`5546156`](https://github.com/stainless-code/codemap/commit/5546156f2f3e26d57321237454a4c4bae7abde6b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` now finds the tests of a deleted file that other files still import, over the CLI, MCP and HTTP. The importers' unresolved imports name the deleted path, so the run selects their tests instead of reporting an empty list as complete. A deleted file that nothing imports still returns no tests.

- [#443](https://github.com/stainless-code/codemap/pull/443) [`0604746`](https://github.com/stainless-code/codemap/commit/06047469c64e756a5e3b7117e2f3f3f7319858f9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` and the `high-crap-score` recipe now finish quickly on repos where many files import each other. Their time and memory no longer multiply with every layer of imports: on a 61-file example, `affected` drops from 12 s and 2.5 GB to 0.1 s and 93 MB. The rows they return are the same.

- [#526](https://github.com/stainless-code/codemap/pull/526) [`5e9f94f`](https://github.com/stainless-code/codemap/commit/5e9f94f40d4ed57ac2bfcaa0ace9dffc4ea46205) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The MCP and HTTP `affected` tools now answer like `codemap affected` in the terminal when no usable index exists — for example a server started without the watcher, before its first full index. They index only the changed files' importer closure, report `coverage: "partial"`, and list the same tests as after a full index. A stale full index is now refreshed before the answer over MCP and HTTP (previously answered as-is). The summary reports `anchor_count` instead of the anchor paths on every transport.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`de5a582`](https://github.com/stainless-code/codemap/commit/de5a5827aa7c6ea7a04b758cad6aee0b64144d9f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` no longer reports a complete list (`terminated_by: "exhausted"`) when a test imports one of this project's own packages by name but that import lands on build output or cannot be mapped to the package's source — a workspace package whose entry is `dist/…`, a custom `exports` condition, or a self-name import. Those runs now report `"unresolved"` and warn, naming the package, over the CLI, MCP and HTTP, with or without an index.

- [#448](https://github.com/stainless-code/codemap/pull/448) [`f84b56a`](https://github.com/stainless-code/codemap/commit/f84b56ac05d8562252ff252b1bb2db96177ec6ba) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected --json --with-summary` says whether the test list is complete. It prints `{matches, summary}`: the same rows, plus the number of tests, the deepest hop reached, index coverage, and `terminated_by`, which is `"depth"` when `max_depth` left files unvisited and `"exhausted"` otherwise. MCP sends the same summary in an `@codemap/affected_summary` block and HTTP in an `X-Codemap-Affected-Summary` header. The default rows don't change.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`5546156`](https://github.com/stainless-code/codemap/commit/5546156f2f3e26d57321237454a4c4bae7abde6b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - New `test_glob_only` option for `codemap affected`, the MCP and HTTP `affected` tools, and the `affected-tests` recipe (`--test-glob-only` on the CLI, or `--params test_glob_only=true`). When on, only files matching `test_glob` — or the default `*.test.*` / `*.spec.*` suffixes when no glob is set — are returned, so helper files that merely contain a `test()` call drop out and the list can go straight to the test runner. Off by default; results are unchanged.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`5546156`](https://github.com/stainless-code/codemap/commit/5546156f2f3e26d57321237454a4c4bae7abde6b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap affected` can now select tests that read a changed file instead of importing it. Declare the link in `.codemap/config.json` as `{ "testReads": [{ "test": "test/source-scan.test.ts", "globs": ["src/**"] }] }`: a matching changed file selects the test at depth 1 over the CLI, MCP and HTTP, even when the file was deleted or never indexed. Entries that match nothing warn instead of failing. No config, no change.

- [#533](https://github.com/stainless-code/codemap/pull/533) [`5a0ef55`](https://github.com/stainless-code/codemap/commit/5a0ef55f290bdd82ac8aeaae1fbab95e70a6e2e4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `agents init --mcp --write` now edits existing MCP and Claude settings files in place: only the codemap entry changes, so your indentation, line endings, comments and numbers survive. Comments, trailing commas and a byte-order mark no longer stop the run; a file that cannot be read is named, the entry to add by hand is printed, the other tools are still written, and the run exits 1. A codemap entry you wrote yourself (another command, your own `env`, flags or `disabled` setting) is kept as it is unless you pass `--force` — that is not a failure, the run exits 0; `--force` replaces your entry too, and while your entry stands the Claude permission for it is skipped and said so. Configs that reach outside the project through a link — the file, a folder on its path, or a chain of links — are no longer written through, and a refused instruction file (such as `CLAUDE.md`) is named as failed while the other targets still run, exit 1.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`067d2e6`](https://github.com/stainless-code/codemap/commit/067d2e68e2ffaa1464c277cc73504f41ad4e6450) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init` changes only its own section in `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and the Copilot instructions. Before, a second run moved your text above the section and removed blank lines, and a file that already described codemap was replaced as a whole. Files that are not UTF-8 are left alone. With `--force`, copied rule files without codemap's marker, written by very old versions, are no longer replaced: delete them and run init again.

- [#466](https://github.com/stainless-code/codemap/pull/466) [`1ce3291`](https://github.com/stainless-code/codemap/commit/1ce3291917f04dbb3633046880aad04e281d3f38) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --mcp` now prints the MCP config instead of writing it. Add `--write` to write it: `--mcp --write`, or `--write` alone. A bare run writes only `.agents/` and codemap's own `.codemap/` state. New flags choose the exact scope: `--agent <ids>` (also `vscode`, `claude-code` and `gemini`), `--targets <ids>`, `--all`, and `--detect`, which wires only hosts that already have a setup in the project. With `--agent`, `--targets`, `--all` or `--detect`, a run also writes the rule or instructions files for the selected tools. `--dir <path>` initializes exactly that folder instead of the project root. Your home folder is written only with `--all` or when you name `windsurf`.

- [#493](https://github.com/stainless-code/codemap/pull/493) [`cbbef3a`](https://github.com/stainless-code/codemap/commit/cbbef3a850639039dedf2bd2c8f9b39a916a682c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `declare function` at the top level of a file now has a symbol, with its parameters and export flags, so `codemap show` finds it and calls link to it. Overloads without an implementation share one symbol, at the first signature. A function inside `declare global` now has a signature that starts with `global`. Functions without a body no longer appear in `untested-and-dead`, `coverage-confirmed-dead`, `worst-covered-exports` or `text-in-deprecated-functions`, and `refactor-risk-ranking` does not count them as exports.

- [#533](https://github.com/stainless-code/codemap/pull/533) [`320a610`](https://github.com/stainless-code/codemap/commit/320a61078cc580b0d1ba62b1287d834b04445323) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `apply --commit` and `rename --commit` refuse when a file they would edit has uncommitted changes, and name the files. Before, your own unfinished lines went into the commit. `--dry-run --commit` says so too. With `--until-empty`, a later pass that reaches such a file stops without a commit; what earlier passes wrote stays on disk and is named. When Git refuses the commit, the error lists the edited files and gives Git's reason.

- [#347](https://github.com/stainless-code/codemap/pull/347) [`275b78b`](https://github.com/stainless-code/codemap/commit/275b78b33fa744c54eece2cee2f92b8440945e8c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Keep unrelated staged changes out of `codemap apply --commit` and preserve the original permissions of rewritten files.

- [#526](https://github.com/stainless-code/codemap/pull/526) [`6cd55bf`](https://github.com/stainless-code/codemap/commit/6cd55bffb6f761bd6c9055ec34a29aacf833279e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply --diff-input` and MCP/HTTP `apply_diff_input` now apply unified diffs exactly when every hunk is an existing-line replacement with equal removed and added lines and matching context validated in hunk order, and otherwise refuse before writing with the file, hunk and a `git apply` hint (file-level refusals name the file, non-diff input names none); replacing a blank line is refused because `before_pattern` cannot be empty. Insertions, deletions, newline changes, new/deleted/renamed files, mode changes, binary diffs, malformed headers, extra hunk-body lines after a header's counts, overlapping or context-less hunks, `.git`-segment paths and non-diff text no longer succeed silently; preamble text (`git show`, `format-patch`) is ignored, blank lines inside a hunk are empty context lines, and quoted non-BMP paths decode correctly. `apply --rows` and `apply_rows` refuse malformed rows instead of dropping them, CLI errors name the field, and an anchored `{row}` without `evidence_hash` is refused. Apply, `rename` and `--diff-input` refuse non-UTF-8 files and leave the whole batch untouched, while UTF-8 files with a byte order mark keep it; CLI `--rows` and `--diff-input` files are decoded as UTF-8 fatally.

- [#474](https://github.com/stainless-code/codemap/pull/474) [`25decb8`](https://github.com/stainless-code/codemap/commit/25decb85db47440813c0729a7dbf4b48cb17d801) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply` and `codemap rename` now refresh the index before they read it, as `codemap query` does. An index from an older version no longer stops them with a database or SQL error. With automatic indexing off, they ask you to run `codemap --full`. The same holds over MCP and HTTP.

- [#370](https://github.com/stainless-code/codemap/pull/370) [`e5812bd`](https://github.com/stainless-code/codemap/commit/e5812bd3b4cac87641f1197a924ff0c040b70848) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refuse apply rows that resolve outside the project, target Git metadata, or were computed against a different version of the file. An apply conflict leaves the entire batch untouched.

- [#415](https://github.com/stainless-code/codemap/pull/415) [`823b495`](https://github.com/stainless-code/codemap/commit/823b495332ba877a96c7dd30f77b24ed5fd62997) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply` refuses rows whose evidence is stale. A row that carries an `evidence_hash` (a decision-surface row from `codemap query --surface`, passed verbatim or flattened with `signal_id`) is recomputed against the current index before anything is written: cited columns plus `files.content_hash` for every path the row cites, the same rules `--surface` used. A row whose evidence changed is refused with reason `evidence stale` (or `evidence unverifiable` when there is no index to check against, or `invalid evidence_hash`), the conflict names its `signal_id`, file and line, and the payload's `hint` says to re-run the recipe and apply the fresh rows. The refusal is an ordinary apply conflict, so the existing all-or-nothing rule holds: one stale row stops the whole batch and nothing lands on disk. Positions are not evidence — line numbers stay out of the hash — but editing a cited file (including moving code within it) changes its content hash after a reindex and invalidates saved evidence. Rows without `evidence_hash` behave exactly as before, and `apply_rows` / `apply_diff_input` over MCP and HTTP go through the same engine.
  A row citing a path that is not an index key (for example a `./`-prefixed spelling of an indexed file) is refused `evidence unverifiable` instead of matching on an empty hash, and `if_hash` never counts as evidence.

- [#538](https://github.com/stainless-code/codemap/pull/538) [`e6989e2`](https://github.com/stainless-code/codemap/commit/e6989e28d0131e17002a67e0ba706710c5ec46d7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - After an update, `codemap audit --base` and `codemap gate --base` no longer compare against a copy of the base that the previous version had indexed. With such a copy, dependencies that the new version finds in both places were reported as added.

- [#379](https://github.com/stainless-code/codemap/pull/379) [`8eed4c3`](https://github.com/stainless-code/codemap/commit/8eed4c3070c8ff35de762c5312cda936dff79098) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Resolve star exports through relayed default imports and speed up indexing wide barrels. Refresh module resolution on full rebuilds so deleted targets can fall back to directory indexes. Dead-code recipes now distinguish import tokens from function reads on the same line.

- [#503](https://github.com/stainless-code/codemap/pull/503) [`5a959f4`](https://github.com/stainless-code/codemap/commit/5a959f40b0cab67ff31ab4491085279988be85ce) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Index very large repositories without running out of memory. Resolving references used to load all of them at once, which ended in `JavaScript heap out of memory` on projects with millions of references. They are now handled 50,000 at a time, with the same result and speed.

- [#526](https://github.com/stainless-code/codemap/pull/526) [`24866ad`](https://github.com/stainless-code/codemap/commit/24866ad48cd435e68a353aa1b03c0b157b90fc49) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Index large repositories much faster. A full index looked through every symbol stored so far for each JSDoc tag and each decorator, so the time grew with the square of the repository size: 2,000 files with JSDoc took 44 seconds to store and now take half a second. With `fts5` on, storing the text of each file had the same problem.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`3356c42`](https://github.com/stainless-code/codemap/commit/3356c42ef974875e1f33631e14402444fdbb2da2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - On macOS, `codemap show` and other read-only commands work under Bun again when Node wrote the index last.

- [#354](https://github.com/stainless-code/codemap/pull/354) [`8780b77`](https://github.com/stainless-code/codemap/commit/8780b771fbff1039f579170d149483e995aabb1b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Index calls from module scope and anonymous callbacks, attributed to the nearest enclosing function, method or class declaration with a name (`<module>` when there is none), and resolve named import aliases and direct namespace-member calls. `caller_scope` shows the callback. Dead-code recipes now account for bound value reads, including callback arguments, and JSX component references.

- [#455](https://github.com/stainless-code/codemap/pull/455) [`44e7d76`](https://github.com/stainless-code/codemap/commit/44e7d760ae737eb4b72be60d92fcda8725f08b0b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `call-path`, `trace`, `symbol-neighborhood` and `explore` no longer follow every path through the graph, so they finish quickly on densely connected code, also when no path exists. The path returned is the same as before. When a hop has call sites in several files, the one shown is now always the first by file path; before, it could change after an incremental reindex. At a depth of 2 or more, `symbol-neighborhood` and `explore` now report each call neighbor once, at its nearest depth, instead of again at every longer route.

- [#538](https://github.com/stainless-code/codemap/pull/538) [`c8932da`](https://github.com/stainless-code/codemap/commit/c8932da53b935625d63ed1c9214d47e06adb23ca) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Huge generated or minified files are indexed much faster: codemap reads a file's references once instead of once per call. One file with 60,000 functions takes about 3 seconds instead of about 6 minutes. The results are the same.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`14ac036`](https://github.com/stainless-code/codemap/commit/14ac0364e0ded626d54f99d6bdbdf5542fd66ae0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - After a rename that only changes upper and lower case, on macOS and Windows, files no longer disappear from the index, show up twice, or keep their old name. File paths and import targets now always use the spelling on disk, also when an import is written in another case, and files with accents in their name are found however the disk stores them.

- [#573](https://github.com/stainless-code/codemap/pull/573) [`72a5d4c`](https://github.com/stainless-code/codemap/commit/72a5d4cbef65077d62ae0a6432bb0e84af3244ed) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The first query after a commit, pull or branch switch no longer reads the whole Git history for `file_churn`: only files that the new commits touched are counted again. A changed file name now counts as a commit to the new name in every run; before, a full index left it out. Files with accents in their names get their counts too.

- [#533](https://github.com/stainless-code/codemap/pull/533) [`d0f5f74`](https://github.com/stainless-code/codemap/commit/d0f5f74d606994c76e87fa17300ffa175ca1b105) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Clearer errors for three small cases. `codemap query` and the query tools say "Ad-hoc SQL is read-only" for `WITH ... INSERT` and `WITH ... DELETE`, where they showed a message of the database driver. `audit --base` and `gate --base` in a shallow clone say that the history is shallow and how to fetch the rest (`git fetch --unshallow`). `validate lib/../lib/utils.js` checks `lib/utils.js` instead of reporting it unindexed.

- [#489](https://github.com/stainless-code/codemap/pull/489) [`c9a1736`](https://github.com/stainless-code/codemap/commit/c9a173607bbcddd650e761fa68e05f30c14000ed) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `--performance` now reports the clone detection phase as `clones_ms`. Enabling clones makes a full index about 13–19% slower and the database about 17–27% bigger on two measured repositories; after an edit, the clone pass runs again over all files (about 0.3–0.6 seconds there).

- [#416](https://github.com/stainless-code/codemap/pull/416) [`62151e6`](https://github.com/stainless-code/codemap/commit/62151e6eca60c3fe219835a413e2d1d9da9bbd3b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Opt-in token-level clone detection: `clones.enabled` (or `--with-clones`) caches each TS/JS file's normalised token stream, finds repeated runs of at least `minTokens` tokens with a suffix array, and fills the new `clone_groups` / `clone_instances` tables. The new `clones` recipe returns copy-paste spans that whole-function `duplicates` matching misses, including blocks inside larger functions. Off by default — no tokenisation and no rows unless enabled.

- [#453](https://github.com/stainless-code/codemap/pull/453) [`6f49567`](https://github.com/stainless-code/codemap/commit/6f4956723750c39ed59a132792dbaa4f525b1bd5) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - New `clone-hotspots` recipe ranks files by duplicated code tokens, so you can see where copied code is concentrated. Overlapping copies count once. It needs `clones.enabled` or `--with-clones`; without it the recipe returns no rows.

- [#411](https://github.com/stainless-code/codemap/pull/411) [`67f0c84`](https://github.com/stainless-code/codemap/commit/67f0c8457628b772e66dfa1f7fa051aede19ab6a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap verify`, which checks citations against a decision surface and the current index. Give it the surface `codemap query --surface` wrote plus what to check — `--cite <signal_id>` and/or `--doc <path>`, which is scanned for `sig_` tokens — and every cited id is re-run through the surface's own statement and recorded params, then reported as `valid` (row present, evidence unchanged), `stale` (row present, evidence changed) or `unknown` (id not in the surface, or the row is gone). Exits `0` when every citation is valid, `1` when any is stale or unknown, and `2` on usage or config errors such as an unreadable surface, params that no longer bind, or an index-schema mismatch. Decision surfaces record the parameter order, so a multi-parameter surface replays its parameters in that order even if the recipe's param declaration has since been reordered; one without a recorded order is refused as a config error (`2`) rather than risking a mis-bound replay — regenerate it with `codemap query --surface`. `--json` prints the report.

- [#463](https://github.com/stainless-code/codemap/pull/463) [`b7466fc`](https://github.com/stainless-code/codemap/commit/b7466fc9d8d07c18b0da15c122b6ca0afa0760ee) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix CSS indexing around backslash escapes (such as `url(foo\'bar.svg)` or `.icon\(small`) and around `(`, quotes or `/*` inside an unquoted `url()`. These could hide a later `@import` or put a CSS variable on the wrong line. Run `codemap --full` to update stylesheets that are already indexed.

- [#529](https://github.com/stainless-code/codemap/pull/529) [`1051f06`](https://github.com/stainless-code/codemap/commit/1051f069faf6e5c6ea56a9e809a1149bc092a080) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A CSS `@import` of another stylesheet in the project (`"./a.css"`, `"a.css"` or `url(./a.css)`) now links the two files, so `impact`, `affected` and `fan-in` include stylesheets. In stylesheets, URLs, package names and paths that look like one (`theme/a.css`) no longer count as unresolved local imports. A missing `./a.css` still does.

- [#526](https://github.com/stainless-code/codemap/pull/526) [`085462e`](https://github.com/stainless-code/codemap/commit/085462ed428a708cfad102aa04bf9f38937e2b7f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A stylesheet that crashes or hangs the CSS parser no longer stops indexing. codemap names the file, lists it in `parse_errors`, and indexes everything else. Before, one such file made the whole project impossible to index. For this, stylesheets are parsed in a separate process. Where codemap can't start one, a crash still ends the run.

- [#396](https://github.com/stainless-code/codemap/pull/396) [`5270c04`](https://github.com/stainless-code/codemap/commit/5270c043586f9babe13569296a95d13f9fe48137) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Scope constructor parameters to the constructor body. `symbols.ts` filed them at the class scope, so a same-named reference in a sibling method bound to the constructor parameter instead of the module import — wrong for bindings, find-references, rename-preview, and callers. They now live on the constructor's own method scope, so one scope walk answers bindings and the evented-call resolver: sibling and static methods see the import, the constructor body sees the parameter, and parameter properties stay on the `this.x` path. Class expressions now record their constructor parameters too.

- [#400](https://github.com/stainless-code/codemap/pull/400) [`4d60b9f`](https://github.com/stainless-code/codemap/commit/4d60b9f585a97082a7734dadd3835d120cae7a01) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap query --surface <file>`, which writes a decision surface: a versioned JSON artifact listing each result row with a stable `signal_id`, an `evidence_hash`, its `row_key`, the recipe, the normalised params, the parameter order the SQL's placeholders bound in, the cited files and the index revision. Ids and hashes are reproducible — re-running on an unchanged index rewrites identical bytes, and line shifts keep ids stable while editing cited content changes the evidence hash. Stdout is unchanged.

- [#414](https://github.com/stainless-code/codemap/pull/414) [`024bc7c`](https://github.com/stainless-code/codemap/commit/024bc7cc61dec1a158ab6d00e7fcb5e5830708e1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Ephemeral follow-ups for `codemap query --ephemeral` and `createCodemap({ ephemeral: true })`:

  - Re-running `createCodemap({ ephemeral: true })` on the same root is safe: it waits for the in-memory work already running, then indexes against the new config, instead of replacing the index a running operation owns.
  - `cm.gate()` builds the in-memory index on first use, like `cm.queryAsync()`, instead of reporting the not-built refusal.
  - A `changed`-scoped gate with `--base` evaluates in ephemeral mode against the in-memory index. An `introduced`-scoped gate with `--base` is still refused, because evaluating it would write a base snapshot under `<state-dir>/audit-cache/`; the refusal comes before any git process or index build.
  - `cm.closeAsync()` returns the queued close, so a failure reaches the caller; `cm.close()` stays synchronous and never leaves an unhandled rejection.
  - The limitations are unchanged: an ephemeral run writes nothing under `<state-dir>`, so data ingested out of band (`codemap ingest-churn`, `codemap ingest-coverage`) is absent and coverage recipes report no measured coverage (for example, `worst-covered-exports` lists exports at 0%). CLI help names `<state-dir>` rather than `.codemap/` when it describes those limits.

- [#561](https://github.com/stainless-code/codemap/pull/561) [`df05be8`](https://github.com/stainless-code/codemap/commit/df05be853ce677f5a6a99e69bd25242caf176c4b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Queries, and `codemap` without changes, are two to three times faster on large repositories: checking whether the index is current now takes one look at the project instead of several. Updating the index after a branch switch or a large pull is up to seven times faster in projects with many JSX files.

- [#458](https://github.com/stainless-code/codemap/pull/458) [`4ecb51b`](https://github.com/stainless-code/codemap/commit/4ecb51b8c296b776ee33dbab00b185060614ea6a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A full index is about a third faster: call resolution now writes all its updates in one transaction.

- [#409](https://github.com/stainless-code/codemap/pull/409) [`1c59710`](https://github.com/stainless-code/codemap/commit/1c59710ed92c6fead60ed2e09f6de79b5c565c78) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Decorator links now resolve to the decorated class or member for multi-line declarations and one-line namespaces. A getter and setter sharing one line links to the first, while computed or string-literal keys and class-expression members stay unlinked. `accessor` fields and class expressions record no decorator rows.

- [#351](https://github.com/stainless-code/codemap/pull/351) [`5581e19`](https://github.com/stainless-code/codemap/commit/5581e198dbebc73fbceaf7af450583df390dd1d7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Return a partial first snippet with `source_truncated: true` when it exceeds the output budget.

- [#350](https://github.com/stainless-code/codemap/pull/350) [`9f355cc`](https://github.com/stainless-code/codemap/commit/9f355ccc6bd1a9bc47a3aa6c37c2eca35bbc690d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refresh symbol references, circular imports and barrel chains after incremental edits, targeted reindexes and deletions.

- [#561](https://github.com/stainless-code/codemap/pull/561) [`ab091ab`](https://github.com/stainless-code/codemap/commit/ab091abc7141f8dbf3fa6faefac95cfb3eaa5fc9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A full index of a very large repository no longer runs out of memory. Codemap now reads and stores 1,000 files at a time, so a repository like VS Code (19,000 files) can be indexed with Node's default settings.

- [#538](https://github.com/stainless-code/codemap/pull/538) [`f10edd9`](https://github.com/stainless-code/codemap/commit/f10edd90c05fc7a38c4a0f49ad386da67f8f5254) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap gate` now builds or refreshes the index before evaluating, using the same auto-index path, `Auto-indexed` stderr line and lock as `codemap query`. `--no-auto-index` and `autoIndex: false` skip the refresh but run the real freshness check (including uncommitted edits), warn on stderr and in `index_freshness`, and still print the verdict; a missing index is refused by name (`codemap gate: no index …`, naming `autoIndex` when config is the reason). `--list`, an empty gate list and a scoped gate without `--base` do no index work. MCP/HTTP `gate` tools and API `gate()` refresh like `query` (API accepts `{ noAutoIndex: true }` and adds optional `index_freshness` only when indexing ran or the index was stale; formatted strings stay unchanged); refresh failures return an error and no verdict, and the remaining `query --no-auto-index` readers keep their existing cheap check.

- [`dc9f845`](https://github.com/stainless-code/codemap/commit/dc9f845b7ae5e68cbd1607b2e2eab89f1893373a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Gate rows now carry `signal_id` and `evidence_hash`, the same values `codemap query --surface` gives for the same recipe or SQL, params, and row. Copy an id from `codemap gate --json` (or from SARIF `partialFingerprints`, annotations, or the markdown comment) and check it with `codemap verify` against a surface for that query. Make that surface before any file changes, or compare `evidence_hash` too. SARIF keeps its rule ids, levels, locations, and messages; annotations and markdown list each finding's id.

- [#486](https://github.com/stainless-code/codemap/pull/486) [`6300296`](https://github.com/stainless-code/codemap/commit/63002962d34f84d352b806a07bde6680bd06cf93) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --git-hooks` installs hooks where Git looks, including the shared folder in linked worktrees, and makes non-executable hooks executable. Below the top of the worktree both hook commands are refused; with `core.hooksPath` (Husky) codemap prints what to add instead and exits 1. `--no-git-hooks` cleans `.git/hooks` and Git's hooks folder (the shared folder too in linked worktrees), leaves a `core.hooksPath` folder outside the project alone, and names Husky files still to clean by hand. Hooks codemap creates start with `#!/bin/sh`, so Git on Windows runs them.

- [#356](https://github.com/stainless-code/codemap/pull/356) [`97f764d`](https://github.com/stainless-code/codemap/commit/97f764defe0125e6b1260ec45066d836c3804727) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Index barrel re-exports as dependency edges. `export * from "./a"` and `export { x } from "./a"` now resolve through the import resolver and land in `dependencies`, so `affected`, `impact`, `fan-in`, cycle and boundary recipes see files reachable only through a barrel. `export *` is stored as export name `*` (was `unknown`), and `export { default as X } from "./a"` stores `default` in `re_export_imported_name` and keeps the module specifier literal so `re_export_chains` walks to the target's default export. Star barrels respect local and explicit exports, omit ambiguous names, and discover names up to 10 hops away.

- [#356](https://github.com/stainless-code/codemap/pull/356) [`97f764d`](https://github.com/stainless-code/codemap/commit/97f764defe0125e6b1260ec45066d836c3804727) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Extract static CommonJS `require("<string>")` calls as `imports` rows, so `.cjs` / CommonJS files get `dependencies` edges and appear in `affected`, `impact`, `fan-in`, cycle and boundary recipes. Only single-argument string-literal calls are extracted; `require(expr)` and template arguments are skipped because the target is not statically knowable.

- [#487](https://github.com/stainless-code/codemap/pull/487) [`c39c574`](https://github.com/stainless-code/codemap/commit/c39c574abf28294fa6caff38a5988bbe13fc632d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `type-ancestors` and `type-descendants` now find base classes and interfaces imported through `export *` barrels. Qualified bases work too: `extends API.Base`, and `extends NS.Base` with `import * as NS` or `export * as NS`. A name that two `export *` lines take from different declarations stays unresolved.

- [#495](https://github.com/stainless-code/codemap/pull/495) [`da49156`](https://github.com/stainless-code/codemap/commit/da49156fbb77da70f9b9410409934c00f6bcdf07) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Codemap can be installed with Homebrew on macOS and Linux: `brew install stainless-code/tap/codemap`. Node comes with it as a dependency.

- [#444](https://github.com/stainless-code/codemap/pull/444) [`88d5b19`](https://github.com/stainless-code/codemap/commit/88d5b1943d7871c6efbd30ed772f312eddce7b3c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap impact --depth 0` now finishes in well under a second on densely connected files and symbols. It visits each one once instead of following every path, which could take minutes and gigabytes of memory. Results are the same at every depth.

- [#514](https://github.com/stainless-code/codemap/pull/514) [`e3967ef`](https://github.com/stainless-code/codemap/commit/e3967ef26a89ea22c5af40f2c367cc60758e2724) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - An incremental run on Node no longer fails with "Maximum call stack size exceeded" when a change affects more than about 120,000 references, for example after switching branches in a project with 1,000 files.

- [#529](https://github.com/stainless-code/codemap/pull/529) [`0c12c37`](https://github.com/stainless-code/codemap/commit/0c12c37ac3229545890c519ad473e07809e04cac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Indexing now skips symbolic links and paths through them in incremental runs, `--files`, the watcher, and scoped runs, matching full rebuilds, and removes old rows when an indexed file becomes such a link. `snippet` no longer reads source through a link that points outside the project.

  `codemap --files` normalizes paths (`./a.ts`, `sub/../a.ts`, Windows separators) before comparing or storing them, and on a project without an index marks the index partial, so whole-project reads rebuild or refuse with the `codemap --full` hint instead of answering from the subset; on an existing full index it stays full. Extending a partial index through `--files` or the watcher recounts the include set, tracked folders replaced by links no longer force full rebuilds, and `query --print-plan` reports symlinked anchors as skipped while writing nothing to the state directory. Concurrent `audit --base` runs wait for the index lock instead of failing.

- [#372](https://github.com/stainless-code/codemap/pull/372) [`2c80dd2`](https://github.com/stainless-code/codemap/commit/2c80dd2d3445b6b2ca4ac82039478097811f9b9a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Indexing ends with one summary line: files, duration, database size and the share of local imports resolved ([#296](https://github.com/stainless-code/codemap/issues/296)).

- [#405](https://github.com/stainless-code/codemap/pull/405) [`55d8573`](https://github.com/stainless-code/codemap/commit/55d85737bd98104c2fc56836b986ef2130afd6c7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Confine `ingest_churn` / `ingest_coverage` payload paths on the MCP and HTTP transports. `codemap serve` and `codemap mcp` previously resolved a caller-supplied path as `isAbsolute(p) ? p : resolve(root, p)` and read it, so an agent or HTTP client could make the process read any file it can reach (`../../.ssh/id_rsa`, `/etc/passwd`, another checkout's config). Both tools now pass `confineToRoot`: the path must resolve inside the project root — a `../` escape, an absolute path elsewhere, or a symlink out of the root is refused before the file is read, for the artifact, the directory input, and every `coverage-*.json` in a `--runtime` directory. JSON parse errors report the path only, never the file's bytes. The CLI keeps its local-trust behaviour (`codemap ingest-churn <path>` / `codemap ingest-coverage <path>` read whatever the user can).

  Confine the paths a coverage payload's **content** names, not just the payload file. `ingestV8` mapped every `file://` `script.url` in a V8 dump to a path and opened it with `readFileSync` unchecked, so a `coverage-*.json` that was itself inside the root — written by an MCP agent's own `apply` tools, or committed to the repo — could still name `file:///etc/passwd` or a key under `~/.ssh` and have its bytes read. Every `file://` script URL now passes `resolveConfinedPayloadPath` (string, symlink, and realpath checks) before the read, on **every** transport: a script outside the project root can never map to an indexed file, so the CLI skips it too rather than reading bytes it cannot use. Out-of-root scripts are skipped, never opened, and counted in the new `skipped.outside_root` field of the ingest result (`codemap ingest-coverage --json`, MCP, HTTP) and in the human-readable output; `skipped.unmatched_files` keeps its previous meaning. Istanbul `path` keys and LCOV `SF:` records never caused a file read, so their out-of-root entries stay dropped-and-counted as before.

- [#412](https://github.com/stainless-code/codemap/pull/412) [`db44e3c`](https://github.com/stainless-code/codemap/commit/db44e3cc4cb8dbd74a2f97515755aabd3021e89c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Safer handling of manually added churn data. Ordinary Git and config churn work as before.

  - Churn data is kept when Git is briefly unavailable in a linked worktree, and during runs that only check part of the project.
  - If the configured `churn.file` can't be read, a full run clears old config rows. Outside a Git repository, it also clears old Git rows.
  - A `churn.file` with no usable paths is reported as broken.
  - `codemap ingest-churn --json`, MCP `ingest_churn` and HTTP `POST /tool/ingest_churn` now count skipped rows in `dropped_paths`.

- [#477](https://github.com/stainless-code/codemap/pull/477) [`0ac2307`](https://github.com/stainless-code/codemap/commit/0ac23072a19390ca25c0f0d4cdd2432686acad38) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --mcp` and the GitHub Action now use the local copy only when `@stainless-code/codemap` is installed, even if `package.json` does not list it. If it is listed but not installed, they run that version when it is a full `x.y.z` or pre-release, optionally with `^` or `~`, and `@latest` otherwise. A package named just `codemap` no longer counts.

- [#533](https://github.com/stainless-code/codemap/pull/533) [`45484fd`](https://github.com/stainless-code/codemap/commit/45484fd545c3c06c30cd9b2e73626094e30254c8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The one-line installers are published: `curl -fsSL https://stainless-code.com/codemap/install.sh | sh` on macOS and Linux, `irm https://stainless-code.com/codemap/install.ps1 | iex` on Windows. They download the verified standalone archive for your system — no Node or Bun needed — and both scripts are also attached to each GitHub release. Pin a version with `CODEMAP_VERSION`, choose the folder with `CODEMAP_INSTALL`, and uninstall with the documented flags. See the install section in the docs.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`439885e`](https://github.com/stainless-code/codemap/commit/439885ea934bd8d8d9fd797583d3ec3f91c2288c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - JSX in `.js`, `.mjs` and `.cjs` files now parses: symbols, components and JSX rows are indexed instead of an "Unexpected JSX expression" parse error with no symbols. Plain JavaScript files parse exactly as before.

- [#500](https://github.com/stainless-code/codemap/pull/500) [`15d85c0`](https://github.com/stainless-code/codemap/commit/15d85c059e16c0943eb1889a59859ee7b10da77f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --mcp --write --mcp-invocation global` writes MCP configs that call a global `codemap` on PATH directly, with no per-launch package-manager wait (without `--write` the flag only prints). `auto` (the default) keeps today's detection, so existing configs and the GitHub Action are unchanged. If no `codemap` is on PATH, init warns that these configs need one, naming `npm install -g @stainless-code/codemap` or `brew install stainless-code/tap/codemap`.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`ab95162`](https://github.com/stainless-code/codemap/commit/ab9516253af204cdec845c1d76084f8a274a1ebc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The `migrate-*` recipes and `replace-marker-kind` now change exactly the name you ask for.

  - `migrate-deprecated` changes every use of the symbol, not only the first call in a function, and never a part of a longer name. It handles aliases, `{ now }` and `L.now()`. A file it can't change correctly stays whole.
  - `migrate-jsx-prop` no longer turns `data-id` into `data-testId` when you rename `id`.
  - `migrate-import-source` changes the module name, not an import with the same name, and works for imports over several lines.
  - `replace-marker-kind` only changes comments in JavaScript and TypeScript, not `const TODO = 1`.
  - `codemap apply` lists the places that the three `migrate-*` recipes leave alone (`skipped_uses`).
  - A file with an attribute like `xlink:href` no longer loses its JSX attributes in the index.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`c7384b4`](https://github.com/stainless-code/codemap/commit/c7384b43a384cdd51bf4813bed0992646eb4161f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - In a monorepo, imports through an alias such as `@/` now follow the `tsconfig.json` of the app they are in. Before, only the tsconfig in the project's root counted, so `affected`, `impact` and references missed these imports without saying so. A new, changed or deleted tsconfig anywhere in the project refreshes the index, and an alias that leads nowhere counts as unresolved instead of external. To use one tsconfig for all files, set `tsconfigPath`.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`439885e`](https://github.com/stainless-code/codemap/commit/439885ea934bd8d8d9fd797583d3ec3f91c2288c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Node `>=22.14.0` is now required: Node 22.12, 22.13 and 23.0 to 23.5 crash codemap's SQLite module with a segfault and no message. On an older Node the CLI prints one line saying which version it needs and exits 1, before loading the native module. Bun is unaffected.

- [#399](https://github.com/stainless-code/codemap/pull/399) [`50add85`](https://github.com/stainless-code/codemap/commit/50add85851bfca0abb47a4784e292f3420ba179d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Churn ingested with `codemap ingest-churn` (MCP/HTTP `ingest_churn`) now survives a rebuild. `file_churn` gains a `source` column (`git` / `config` / `manual`) and a preserved copy of the payload lives in a new `file_churn_ingest` table, so **derived rows win per path and manual rows fill only the gaps**: a churn value you ingested by hand keeps applying through `--full`, `SCHEMA_VERSION` and incremental runs, a Git-tracked path still switches to Git's value, and a pass whose `git log` failed keeps the derived rows it already had. Re-ingesting replaces the set — updated values apply immediately, a smaller payload removes only manual rows, and Git/config rows are never touched. Rows for paths the current index does not list are kept and apply once the path is indexed again; the output reports them as `preserved_unindexed` (`skipped_unindexed` stays as a deprecated alias) and reports `shadowed` for preserved rows a Git/config row currently covers.

  The first run after an upgrade from 0.11 or older rebuilds the index and fills churn again from Git. If you imported churn with `codemap ingest-churn`, import it once more.

  A configured `churn.file` that stops loading no longer keeps scoring stale values: a full refresh clears only its own config-derived rows, and only when the file is actually missing or invalid — a scoped, incremental or idle pass, or a valid file that simply shares no path with the current index, leaves them alone. A Git that cannot answer (missing binary, a `safe.directory` / dubious-ownership refusal) keeps its rows like a failed `git log`; only a checkout that is genuinely not a Git work tree clears them.

  `codemap ingest-churn` now normalizes payload `file_path` values to project-relative POSIX keys (absolute paths under the root, `./` prefixes, Windows separators; paths outside the root are dropped), and refuses a payload whose rows all miss a non-empty index (`no row matching an indexed file; check the paths are project-relative`) with the preserved set untouched, so a mis-pointed payload can no longer wipe manual churn that works. Schema moves to v41 (0.11.7 shipped v40) with a same-version rebuild check for dev indexes built before the column, and the `meta.churn_source` marker is gone — provenance lives on each row.

- [#391](https://github.com/stainless-code/codemap/pull/391) [`bc75c76`](https://github.com/stainless-code/codemap/commit/bc75c76d9a840c5ab14574fa63503f5d46867d6c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Close the `--print-plan` under-coverage gaps tracked by [#387](https://github.com/stainless-code/codemap/issues/387). A preview no longer trusts a stale index: with auto-index on it falls back to the disk scan (or `full` for a graph walk) and says the index is behind the checkout, while with auto-index off it reads the same stale index the run would. Directory-resolving importers (`./`, `../`, extensionless and directory paths) and import specifiers separated by comments are no longer dropped. A non-equality name predicate (`LIKE`, `IN`, …) and an index whose `calls` table predates `provenance` now plan `full` instead of under-planning. Quoted table names (`[references]`, `"calls"`, backticks) are recognised in recipe SQL, the call walk keeps the files that record traversed edges even when they declare neither endpoint, and every frontier read runs in one read transaction so a concurrent incremental commit cannot mix revisions.

- [#362](https://github.com/stainless-code/codemap/pull/362) [`a067217`](https://github.com/stainless-code/codemap/commit/a067217ffa6d20b0d3fa81b4278e39d3f6e79db0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Query errors now suggest column, table, and recipe names, distinguish missing indexes from typos, and point multi-statement queries to batch mode across CLI, MCP, and HTTP.

- [#357](https://github.com/stainless-code/codemap/pull/357) [`cb24252`](https://github.com/stainless-code/codemap/commit/cb24252e24ad991253d503a4788eb9281481e175) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Describe bundled recipes by their results and when to use them, with a catalog check for id echoes and descriptions over 160 characters.

- [#344](https://github.com/stainless-code/codemap/pull/344) [`086514b`](https://github.com/stainless-code/codemap/commit/086514b46f3f39d448ce8f7a494095ad8725cf4d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Resolve imports when the project root contains a symlink. Support TypeScript source files imported with `.js`, `.mjs`, or `.cjs` extensions, including package self-references through `exports`. JavaScript files keep importing the `.js` file they name when a same-named TypeScript sibling exists.

  Package exports pointing to unindexed build output do not create source dependency edges. Codemap does not infer a build-to-source mapping.

- [#346](https://github.com/stainless-code/codemap/pull/346) [`4f9344d`](https://github.com/stainless-code/codemap/commit/4f9344de6a0ea73cec72d21ec69eaef0ae23d3a9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Ad-hoc SQL (CLI, MCP and HTTP `query` / `query_batch`) now runs on a read-only database connection and must start with `SELECT`, `WITH`, `VALUES`, `EXPLAIN` or `PRAGMA`. Statements that could open or create files outside the index, such as `ATTACH` and `VACUUM INTO`, are rejected with an explanatory error.

- [#388](https://github.com/stainless-code/codemap/pull/388) [`7471f49`](https://github.com/stainless-code/codemap/commit/7471f498d4bbcd9d01228cc98a6c61dba69100d8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Recipes declare an `anchor` (`symbol`, `file`, or `global`) in their Markdown frontmatter; recipes that omit it derive one from their params and fall back to `global`. `codemap query --recipe <id> --params … --print-plan` prints the files a scoped index would need for that run — the symbol's declaring files plus its walk, the file paths plus their imports and importers, or `full` for whole-repo recipes — without indexing or executing the query. Three optional frontmatter keys record how far past the anchor a recipe's SQL walks, so the plan covers what the run reads instead of one hop: `plan_scope` (`neighbours` default, `importers`, `calls`, `ancestors`, `descendants`), `plan_depth_param` (the param that caps the walk), and `plan_prefix` (a file param the SQL uses as `file_path LIKE value || '%'`, expanded to every file under it — `stale-imports` `in_file`). A graph walk without a usable index reports `full` with an honest reason. It reads the existing index when present and otherwise says which state it found (absent, missing the planner tables, or unopenable) and falls back to a whole-word text scan. `codemap recipes` and `codemap query --recipes-json` expose the resolved anchor on every entry.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`998d72b`](https://github.com/stainless-code/codemap/commit/998d72bbb4d7cd41b4ee8d8f3b7c012751455d80) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `stale-imports` and `add-jsdoc-deprecated` now suggest edits that fit the source line as it is written: quotes, spacing, aliases, `import type`, import attributes, several unused names, `async` functions, generators, CRLF and byte order marks. `codemap apply` accepts them, and an edit never touches other code on the line. Lines that can't be edited safely get no row: multi-line imports, several statements on one line, namespace imports and comments. A file that changed or is missing is left out of a query and is a conflict in `apply`. The rows name the finding (`source` and `unused_names`, or `file_path` and `name`), so gates and baselines no longer count a moved line as a new finding, and ids from a gate work in `codemap verify` and `apply --rows`. Baselines of these two recipes that 0.11 saved must be saved again.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`afbc2cc`](https://github.com/stainless-code/codemap/commit/afbc2ccc69361a0e0f65dd56257255def07e2ca7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap rename` now also lists imports of your own workspace packages when they lead to a build (`./dist/index.js`) or to a copy in `node_modules`. Only the definition was renamed, and the imports were left alone without a word. This covers named and namespace imports, re-exports, `require`, `await import` and mocks.

  A running server now sees a new or renamed workspace package when it plans a query.

- [#410](https://github.com/stainless-code/codemap/pull/410) [`bdd3c06`](https://github.com/stainless-code/codemap/commit/bdd3c06ace76ae06494cf7b4276e8269363db1f7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Complete `rename`: `rename-preview` emits one row per occurrence it renames. Namespace members get `namespace_member` rows with a receiver-qualified pattern (`L.fn` → `L.newName`, `L?.fn` → `L?.newName`), so a homonym behind a different receiver keeps its name, including through an `export *` barrel (`import * as L from "./barrel"`). A two-column `L?.fn` row is emitted only with a column-correlated proof that the separator is `?.`; other spellings (`L .fn`, `L!.fn`, `wrap(L).fn`) and non-call `L?.fn` property access get no row. Direct and barrel consumer imports are built from `import_specifiers` and addressed by the imported name's own line and column, so `import { fn as g }` renames `fn` and leaves `g` alone, including in multi-line statements; a self-aliased `import { fn as fn }` renames both tokens so uses stay bound. Recursive uses inside the definition are renamed, as are uses that share a line with an import specifier or with another use, and a shadowed call on the same line keeps its name. `apply` no longer aborts a whole rename with `duplicate edit on same line` for several edits on one line: each row claims its own column span (column-addressed rows first, then the leftmost unclaimed occurrence) and the line is rewritten right-to-left, while rows with no distinct span left still conflict before anything is written. A row carrying `column_start` claims only at that exact column — a stale column is `line content drifted`, never a scan to another occurrence — so a wrong edit is never written. `--format diff-json` claims spans in the same order. See the recipe's documented limits.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`051c223`](https://github.com/stainless-code/codemap/commit/051c223aea662ba7762701df6d45ca77772f38bf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap rename` now lists named imports and re-exports of your own workspace packages that it can't resolve, for example with a custom condition in `exports` or before the packages are installed. They were left alone without a word when `exports` names a source file. Packages that can't export the name are no longer listed. A string that names a member of an imported module, such as `vi.spyOn(lib, "fn")`, is listed too.

- [#561](https://github.com/stainless-code/codemap/pull/561) [`5324a51`](https://github.com/stainless-code/codemap/commit/5324a51040aba6a2ab35578ad0d374baab5b26e8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap rename` and `codemap apply rename-preview` now say what they can't do, also over MCP and HTTP.

  They stop with an error, and change nothing, when:

  - the new name is not valid, is a reserved word, or already means something else in the same scope, in an edited file or in a barrel
  - the old name, the `--define-in` file or the `--kind` does not exist, or a path is outside the project
  - the symbol is a class member, an exported member of a namespace, or a global declaration
  - the file with the definition has a syntax error

  They list more uses they leave alone in `skipped_uses`: dynamic imports, `require`, mocks, nested namespaces, module objects stored in an object or array, own packages that do not resolve, `declare module` blocks, types in JSDoc, places outside `--in-file`, and files that have a syntax error or can't be read. `--define-in ./a.ts` now works.

  `codemap apply --rows` and `--diff-input` still write exactly the rows they get. The rename itself is much faster in large repositories.

- [#374](https://github.com/stainless-code/codemap/pull/374) [`143fbf5`](https://github.com/stainless-code/codemap/commit/143fbf5b7a1b9dfc10aee520483082f358bcf410) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Incremental indexing no longer re-reports an uncommitted deletion on every run; only indexed paths count as deleted ([#369](https://github.com/stainless-code/codemap/issues/369)).

- [#375](https://github.com/stainless-code/codemap/pull/375) [`c119ccf`](https://github.com/stainless-code/codemap/commit/c119ccf1de3258853857a903f08f2635e0f3bd7b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Count resolved aliased and namespace imports, including consumers reached through barrels, in the unused-export and unused-type-member recipes.

- [#353](https://github.com/stainless-code/codemap/pull/353) [`760ef67`](https://github.com/stainless-code/codemap/commit/760ef67adc94acbc73974eaa5c31367fc5a8e8d0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Honor Git ignore rules during full and incremental indexing. The next incremental run removes previously indexed files that are now ignored, including their full-text search rows.

  Incremental indexing also removes missing files that Git's diff and status omit, including deleted untracked files.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`067d2e6`](https://github.com/stainless-code/codemap/commit/067d2e68e2ffaa1464c277cc73504f41ad4e6450) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - SARIF output writes file paths as valid URIs, so findings in files such as `app/[slug]/page.tsx` pass a schema check. `codemap pr-comment` still shows the plain path.

- [#378](https://github.com/stainless-code/codemap/pull/378) [`4d96ab6`](https://github.com/stainless-code/codemap/commit/4d96ab6eaa34a92d758e28bcfe81b21c8463cba7) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Speed up small reindexes and refresh calls through nested barrels when their target changes.

- [#404](https://github.com/stainless-code/codemap/pull/404) [`e7ac9ac`](https://github.com/stainless-code/codemap/commit/e7ac9ac0b77152f3d216db98d237c37451f4c1c0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Answer file-anchored recipes on an unindexed repo by indexing only what the plan reads. `codemap affected <file>` and `query --recipe affected-tests` now index the changed files' importer closure — walked on disk through barrel files when no index exists — instead of crawling the tree, and report `coverage: partial` with indexed/included counts in `index_freshness` and on stderr. `codemap affected` may now build or extend the index; pass `--no-auto-index` for read-only CI, which reads the existing index, answers a partial index only for a plan it already covers, reports a missing index instead of creating one, and writes nothing (no scoped index, no refresh, no recipe-recency bump). A whole-repo recipe on a partial index rebuilds fully (or refuses when auto-index is off). Every reader that answers over the whole tree — `gate`, `show` / `snippet`, `trace` / `explore` / `node`, `audit`, `validate`, `impact`, `affected` outside its scoped path, and the `file` / `symbols` CLI twins of the `codemap://files/{path}` and `codemap://symbols/{name}` resources, on the CLI, MCP and HTTP alike — goes through one guard that rebuilds first (or refuses with the `codemap --full` hint when automatic indexing is off) instead of answering from a subset of the tree. The guard fails closed: an index that exists but cannot be read is refused (never treated as complete), and a missing index is still left to the caller's own path.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`b931d8f`](https://github.com/stainless-code/codemap/commit/b931d8f11096fe6a2fefd78c9fc0199935c12508) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The first name lookup or `codemap affected` in a project without an index no longer reads the whole Git history. The first query that needs churn builds the full index, and with a partial index `codemap ingest-churn` also accepts project files that are not indexed yet.

- [#533](https://github.com/stainless-code/codemap/pull/533) [`8862e67`](https://github.com/stainless-code/codemap/commit/8862e67711b09b44d9e18dfd84036be3f05b2093) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Looking up a name in a project without an index no longer waits for a full index. `find-symbol-definitions`, `find-references`, `find-write-sites`, `find-call-sites`, `find-export-sites`, `find-import-sites`, `find-jsx-usages`, `add-jsdoc-deprecated`, and `deprecated-usages` index only the files that contain the name, and return the same rows as before. The result says how much is indexed, for example `Index coverage: partial — 54 of 5559 files indexed`. The first recipe that needs the whole repo builds the full index.

- [#561](https://github.com/stainless-code/codemap/pull/561) [`ab091ab`](https://github.com/stainless-code/codemap/commit/ab091abc7141f8dbf3fa6faefac95cfb3eaa5fc9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap mcp` and `codemap serve` now answer at once, also while the first index is being built. The tool list, `/health` and other requests that need no index no longer wait for it. A call that needs the index waits up to 20 seconds, then says that the index is being built and how far it is (HTTP: status 503 with `Retry-After`). Both servers also exit at once when the client leaves or you stop them, instead of up to 40 seconds later on large projects. `codemap serve` keeps its file watcher open between requests: closing it after 5 idle seconds could block every request, also for up to 40 seconds.

  A full rebuild no longer exposes a half-built index. Until the new one is complete, commands and servers read the previous index or wait, and an interrupted rebuild leaves the previous index as it was. A rebuild now needs free disk space of about the size of `.codemap/index.db`.

  `show`, `snippet`, `node`, `trace`, `explore`, `impact`, `affected`, `context`, `validate`, `gate`, `file`, `symbols` and `schema` no longer answer from an index that another codemap version wrote or that was never finished. They build the index first, as `query` does. With automatic indexing off, they ask you to run `codemap --full`, and a server no longer builds the index by itself.

- [#529](https://github.com/stainless-code/codemap/pull/529) [`b556f05`](https://github.com/stainless-code/codemap/commit/b556f0562816a3d47d523166463f99d18b384364) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The skill now names the citation rules where agents start a report: the overview, the recipes and audit topics, and the `unimported-exports` recipe say how to save a surface with `codemap query --surface` and put each finding's `[codemap:sig_...]` token next to its claim. The address `codemap://symbols/{name}` now answers over MCP as documented, not only the form with `?in=`, and `?in=` accepts paths with `+`. The `codemap audit` example for CI now passes the `--base` it needs and fails when the audit itself fails.

- [#462](https://github.com/stainless-code/codemap/pull/462) [`4150876`](https://github.com/stainless-code/codemap/commit/4150876ff58c34419127ea95ce08eda8440b407a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - New skill topic `citations` (`codemap skill citations`): when to cite a codemap finding in a review or report, how to write the citation, and how to check it with `codemap verify` before posting. The overview now points agents to it.

- [#475](https://github.com/stainless-code/codemap/pull/475) [`e350300`](https://github.com/stainless-code/codemap/commit/e3503003eac23ff4a06a4e6a8761bd954065c3bd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap skill <topic> --help` and `codemap skill --full --help` now print the help. An unknown topic followed by more arguments now lists the valid topics.

- [#452](https://github.com/stainless-code/codemap/pull/452) [`036a933`](https://github.com/stainless-code/codemap/commit/036a9335470372d07041362ed7cee5a66aee8a62) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap skill` now prints a short topic index instead of the whole document. Run `codemap skill <topic>` for one topic or `codemap skill --full` for everything. Over MCP and HTTP, `codemap://skill` returns the index, `codemap://skill/<topic>` one topic and `codemap://skill/full` everything. If codemap prints a pointer warning, run `codemap agents init --force` once to refresh the files it wrote.

- [#376](https://github.com/stainless-code/codemap/pull/376) [`8ec8e0d`](https://github.com/stainless-code/codemap/commit/8ec8e0d4ba4932e839c512fc820e89a96306e150) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Retry transient SQLite lock contention during indexing and read-only queries. Persistent lock errors report which operation ran out of retries.

- [#454](https://github.com/stainless-code/codemap/pull/454) [`7b0905b`](https://github.com/stainless-code/codemap/commit/7b0905bc93a71b6e30774201e737419de1ee0e2b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - The standalone archives on GitHub releases run codemap without Node or Bun on the machine.

- [#471](https://github.com/stainless-code/codemap/pull/471) [`fa3c49f`](https://github.com/stainless-code/codemap/commit/fa3c49f74bc764f0585340d70b47394a9165a8a2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - GitHub releases now include standalone archives for macOS (Apple silicon and Intel), Linux (x64 and arm64) and Windows x64.

- [#402](https://github.com/stainless-code/codemap/pull/402) [`4487075`](https://github.com/stainless-code/codemap/commit/448707508eca1257089cd538cf2ef5981e74907a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Bound the star-route cache for barrels with heavily overlapping exports, in memory and CPU. A star barrel retains its name → branches table only while it fits a graph-wide branch-reference budget (`STAR_ROUTE_CACHE_LIMITS`); past it the barrel keeps a file → targets index within a reach-entry budget and answers each lookup from the files that export the name, instead of holding the full name × star-target cross-product. Memory stays bounded in every case: once a pass also spends the reach-entry budget, the remaining barrels scan their targets' reaches per lookup, trading CPU for the memory ceiling. `re_export_chains` rows are unchanged. On the 500-relay / 4,000-name corpus from [#381](https://github.com/stainless-code/codemap/issues/381) the pass holds ~4 MiB of live heap; on the `wide` probe — route memory just past the ceiling, wide reaches, non-ambiguous names — it retains 60,000 branch references where an unbounded pass retains 100,000 and completes in about a quarter of that pass's time (`bun run perf:star-routes`, `bun run perf:star-routes -- --shape wide`).

- [#541](https://github.com/stainless-code/codemap/pull/541) [`439885e`](https://github.com/stainless-code/codemap/commit/439885ea934bd8d8d9fd797583d3ec3f91c2288c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - A file that cannot be read (for example `chmod 000`) no longer disappears silently: it stays out of the index, the run warns about it (naming the first five), and it indexes normally on a later run once it can be read again. A file that vanished during the run is not an error.

- [#429](https://github.com/stainless-code/codemap/pull/429) [`623b2ce`](https://github.com/stainless-code/codemap/commit/623b2ceb1770f614946e006e7e6c67a39c71aeac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap verify` now reports most broken citation ids in scanned text as `unknown` with reason `malformed` instead of skipping them, so a review with a broken id that is detected fails (exit 1) instead of passing.

- [#488](https://github.com/stainless-code/codemap/pull/488) [`e3f0988`](https://github.com/stainless-code/codemap/commit/e3f0988f7246d2247932bb9f0611b8466f511548) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap` now honours a per-project version pin. Commit one exact version in `.codemap/version` (for example `0.12.0`) and every `codemap` started in that project — CLI, `mcp`, or `serve` — runs that version, downloading the verified standalone archive once if needed. Only versions with standalone archives can be pinned. A project-local install in `node_modules` runs itself as before.

- [#568](https://github.com/stainless-code/codemap/pull/568) [`b68197d`](https://github.com/stainless-code/codemap/commit/b68197ddd6b319afc9a28fc509f92d8edbe3198a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap mcp`, `codemap serve` and `codemap watch` now work on macOS in projects with more than about 10,000 files. The file watcher kept one file open per watched file, so every query failed with `spawn EBADF`. On macOS and Windows, codemap now uses a single system watch for the whole project, and the watcher also stops at once.

- [#481](https://github.com/stainless-code/codemap/pull/481) [`8a49bfd`](https://github.com/stainless-code/codemap/commit/8a49bfd83a28ea8fcffddb8db85a16fbeb9de1fb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - On Windows, `codemap audit --base` and `codemap gate --base` no longer fail in Git Bash and GitHub Actions, and file churn is found when the project path uses a short name such as `RUNNER~1`.

- [#471](https://github.com/stainless-code/codemap/pull/471) [`fa3c49f`](https://github.com/stainless-code/codemap/commit/fa3c49f74bc764f0585340d70b47394a9165a8a2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - On Windows, codemap now finds the links between files. Before, no import resolved to an indexed file, so dependents, impact, affected tests and unused exports were wrong. Run `codemap --full` once on Windows.

- [#371](https://github.com/stainless-code/codemap/pull/371) [`ab5ef79`](https://github.com/stainless-code/codemap/commit/ab5ef79e86790d865dc0236652e7536d85dc5a75) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Keep concurrent HTTP and MCP requests on the live project while an audit or gate builds a cold base snapshot.

- [#541](https://github.com/stainless-code/codemap/pull/541) [`b931d8f`](https://github.com/stainless-code/codemap/commit/b931d8f11096fe6a2fefd78c9fc0199935c12508) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Try Codemap on any project without installing it or writing a file: `npx @stainless-code/codemap query --ephemeral --recipe find-symbol-definitions --params name=foo`. With `--ephemeral`, the common name lookups (`find-symbol-definitions`, `find-references`, `find-call-sites`, and others), `affected-tests`, and `stale-imports` with `in_file` now index only the files they need, in memory, and say how many. Other queries say that they need the full index, and build it in memory.

## 0.11.7

### Patch Changes

- [#235](https://github.com/stainless-code/codemap/pull/235) [`edd1c36`](https://github.com/stainless-code/codemap/commit/edd1c36f6a311d14259807ce9e900ffb2ca300d4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refresh runtime and toolchain dependencies. `better-sqlite3` 13 requires Node `>=22`, so published `engines.node` is now `>=22.12.0` (Node 20 dropped). `oxc-parser` 0.147 plus a heritage extractor skip for oxc's dummy recovery of invalid `interface extends`. Audit overrides pin patched `hono`, `@hono/node-server`, and `postcss`.

## 0.11.6

### Patch Changes

- [#231](https://github.com/stainless-code/codemap/pull/231) [`9b31170`](https://github.com/stainless-code/codemap/commit/9b31170d20c08608e320a517cd2bb3aed8e80dcb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Stop mirroring skills into `.cursor/skills` during `codemap agents init`. Cursor loads skills from `.agents/skills/` natively, so the extra copies double-registered.

## 0.11.5

### Patch Changes

- [#222](https://github.com/stainless-code/codemap/pull/222) [`8f45212`](https://github.com/stainless-code/codemap/commit/8f45212bd01f7a12a77069a4499def1a1f1b7374) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix recipes with `boolean` params failing on Node when run with defaults. Boolean params now bind as `0` / `1`, so recipes like `churn-complexity-hotspots` and `stale-imports` work again.

## 0.11.4

### Patch Changes

- [#204](https://github.com/stainless-code/codemap/pull/204) [`1359b49`](https://github.com/stainless-code/codemap/commit/1359b49f95b21ef1bd3cb8b64c649634f0c11756) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Stop repeating the brand one-liner in site, OG, and npm descriptions.

## 0.11.3

### Patch Changes

- [#202](https://github.com/stainless-code/codemap/pull/202) [`c629c55`](https://github.com/stainless-code/codemap/commit/c629c55ec2199ea4dc10e51d66c50520b954d866) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add public docs site at https://stainless-code.com/codemap (guides, recipes, concepts, reference, and library API).

## 0.11.2

### Patch Changes

- [#186](https://github.com/stainless-code/codemap/pull/186) [`cdacb91`](https://github.com/stainless-code/codemap/commit/cdacb91643bd97fee54cccd83aea2e4dde98c02b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refresh dependency tree to latest compatible releases. Interactive `codemap agents init` note text stays dimmed.

- [#187](https://github.com/stainless-code/codemap/pull/187) [`4afb0e2`](https://github.com/stainless-code/codemap/commit/4afb0e2c76263cdf9b7fe63c3d67b6c93f9b2ace) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Publish to npm via trusted publishing (GitHub OIDC) with Sigstore provenance, so released tarballs are verifiably built from this repo. Mark the library `.` export as side-effect-free for bundler tree-shaking.

## 0.11.1

### Patch Changes

- [`3aff237`](https://github.com/stainless-code/codemap/commit/3aff23766db67e8e171ea7d8ef1183f4a9631f76) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refresh runtime and toolchain dependencies (better-sqlite3, oxc-parser, oxfmt, oxlint, and related dev tooling) to latest compatible releases. Pin transitive hono and js-yaml to patched versions so dependency audits report no known vulnerabilities.

## 0.11.0

### Minor Changes

- [#178](https://github.com/stainless-code/codemap/pull/178) [`36106ff`](https://github.com/stainless-code/codemap/commit/36106ff66b691bfbe682da5e5cb29a1779e24a1e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add structural duplicate detection: `symbols.body_hash` at index time (canonical function body AST) and bundled `duplicates` recipe. Schema version 39 — existing indexes rebuild on next `codemap` run. Function-shaped symbols only; trivial one-line bodies skipped. Triage collisions with `snippet` — shared control-flow skeletons can false-positive.

- [#179](https://github.com/stainless-code/codemap/pull/179) [`8595173`](https://github.com/stainless-code/codemap/commit/8595173216db236050a363fcffc98d9c60471c44) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add churn × complexity hotspot ranking: `file_churn` refreshed on every index from git history, with `codemap ingest-churn`, MCP/HTTP `ingest_churn`, and config `churn.file` for non-git repos. Schema version 40 — existing indexes rebuild on next `codemap` run. New `churn-complexity-hotspots` recipe ranks files or symbols (`by_symbol`) by change frequency × complexity with normalized 0–100 scores and `churn_trend`. Outcome alias `hotspots` still maps to fan-in.

- [#173](https://github.com/stainless-code/codemap/pull/173) [`d4982c4`](https://github.com/stainless-code/codemap/commit/d4982c49fd7a96a5185ed09bccca8caac0911c77) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add SonarSource cognitive complexity on `symbols` (same function-shaped coverage as cyclomatic, including class methods). Schema version 38 — existing indexes rebuild on next `codemap` run. New recipe `high-cognitive-complexity`; `high-complexity-untested` rows include `cognitive_complexity`.

### Patch Changes

- [#177](https://github.com/stainless-code/codemap/pull/177) [`bb8bae9`](https://github.com/stainless-code/codemap/commit/bb8bae9492c879fa8d7b82ef726b9fe82b8705d6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - On `audit --base <ref>` (CLI / MCP / HTTP), each `added` row carries `attribution: introduced | inherited` (branch-new vs pre-existing at merge base). `--summary` adds `added_introduced` / `added_inherited` per delta.

- [#172](https://github.com/stainless-code/codemap/pull/172) [`cf7df2f`](https://github.com/stainless-code/codemap/commit/cf7df2fd94a855f0f48bc8ce509836e7f3e6d8d2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `query --format codeclimate` (GitLab Code Quality JSON) and `query --format badge` (markdown issue-count line or `codemap-badge/v1` JSON via `--badge-style json`). Available on CLI, MCP, and HTTP query tools.

- [#183](https://github.com/stainless-code/codemap/pull/183) [`b509e4c`](https://github.com/stainless-code/codemap/commit/b509e4c808a3652604357dcea64a34833de0f74f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add hash-stable `map_id` and `codebase_map` routing hints to `context` responses (CLI, MCP, HTTP). MCP initialize instructions now include `map_id` and top hub paths. Opt out with `--no-codebase-map` or `include_codebase_map: false`; omitted when `compact`.

- [#176](https://github.com/stainless-code/codemap/pull/176) [`16687a0`](https://github.com/stainless-code/codemap/commit/16687a0d0bf403d2278d763c355575e161142eaa) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `coverage-confirmed-dead` recipe: static dead exports with `confidence` (`high` when ingested 0% coverage, `medium` when unmeasured), plus `reason` and `caller_count`.

- [#174](https://github.com/stainless-code/codemap/pull/174) [`a11242e`](https://github.com/stainless-code/codemap/commit/a11242e887c76bc439bb5fb09cc0d9589319e584) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `reason` and `evidence_json` columns on high-judgment recipe rows (`boundary-violations`, `deprecated-symbols`, `unimported-exports`) so agents can cite detection path before `apply` or manual edits.

- [#175](https://github.com/stainless-code/codemap/pull/175) [`af86d10`](https://github.com/stainless-code/codemap/commit/af86d100f3c6f107b575589a9a244728ea53e0b6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `high-crap-score` recipe: CRAP ranking with measured coverage when ingested, or graph-estimated 85/40/0% tiers from test reachability otherwise.

  Extend `unimported-exports` with `unresolved_import_blind_spot` reason and `evidence_json` (unresolved import hop) so dead-export / high-CRAP triage does not over-trust the graph past alias blind spots.

- [#181](https://github.com/stainless-code/codemap/pull/181) [`aae172f`](https://github.com/stainless-code/codemap/commit/aae172f40bd2afd214d93e8d2e9941b0b1471312) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Scope `codemap impact` and MCP/HTTP `impact` homonym symbols: `--in` / `in` disambiguates by defining file (same prefix/exact rules as `codemap show --in`); unscoped homonyms union per-defining-file call graphs instead of merging by name only. Mismatched scope returns empty `matches` with `skipped_scope`.

- [#170](https://github.com/stainless-code/codemap/pull/170) [`e74410c`](https://github.com/stainless-code/codemap/commit/e74410cf2fd0095cca83ca501b8d69786fc17b56) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - MCP `tools/list` and HTTP `GET /tools` expose advisory `readOnlyHint`, `destructiveHint`, and `idempotentHint` per tool so clients can gate auto-approval. Apply tools carry `destructiveHint`; read-only query tools carry `readOnlyHint`.

- [#180](https://github.com/stainless-code/codemap/pull/180) [`a5caca8`](https://github.com/stainless-code/codemap/commit/a5caca8e5ba5d08206fe68228e0d9dff8a17e014) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Harden read surfaces: `codemap query --format …` blocks index mutations via the same read-only guard as `--json`; `codemap serve` requires `--token` when `--host` is not loopback (any `127.0.0.0/8` address counts as loopback, so `--token` stays optional on `127.0.0.2` and similar); `codemap validate` (and MCP/HTTP `validate`) can return `rejected` rows with optional `reason` (`path escapes project root` | `path escapes via symlink` | `path resolves outside project root`) — output `path` keys are always project-relative POSIX paths.

- [#182](https://github.com/stainless-code/codemap/pull/182) [`3568c5f`](https://github.com/stainless-code/codemap/commit/3568c5f3e0f83f05ca0aaf9eebd7d0f0b69bb4cf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `createCodemap()` and the CLI now reject invalid project config at load time. A second `createCodemap()` with a different project root in the same process throws (audit `--base` worktree reindex is exempt).

- [#184](https://github.com/stainless-code/codemap/pull/184) [`fb73e0d`](https://github.com/stainless-code/codemap/commit/fb73e0d272a0d5b93cd143f61054a7b927b4332b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `show` and `snippet` now use fast equality lookup for exact `name` and lone `name:Token` queries (no wildcards); substring, multi-field, and FTS paths stay on the broader slow tier. CLI help, MCP tool descriptions, and bundled agent guidance document the two tiers.

## 0.10.1

### Patch Changes

- [#169](https://github.com/stainless-code/codemap/pull/169) [`1632bdd`](https://github.com/stainless-code/codemap/commit/1632bdd5cff7560bf6d437f2c6bd940996d20bc3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Refresh runtime and toolchain dependencies (oxc-parser, oxc-resolver, oxfmt, oxlint, @clack/prompts, tinyglobby, and related dev tooling) to latest compatible releases.

- [#166](https://github.com/stainless-code/codemap/pull/166) [`4bfb067`](https://github.com/stainless-code/codemap/commit/4bfb06732d5ebdc607bdf73b0460cd25cc926d38) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap rename` CLI alias for homonym-safe renames via `apply rename-preview` (`--define-in`, `--in-file`, `--kind`).

- [#167](https://github.com/stainless-code/codemap/pull/167) [`231d6cc`](https://github.com/stainless-code/codemap/commit/231d6cc32d77fa94b69ded7394457dfc558060c8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add MCP/HTTP transport parity for coverage ingest and query baselines: new `ingest_coverage` tool (CLI twin `codemap ingest-coverage --json`) and optional `baseline` param on `query` / `query_recipe` (same diff envelope as `codemap query --baseline`). Tool count 19 → 20.

## 0.10.0

### Minor Changes

- [#164](https://github.com/stainless-code/codemap/pull/164) [`8c7064a`](https://github.com/stainless-code/codemap/commit/8c7064a946df4108d940d74d182ac5f9430a8178) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add optional heuristic call edges (`calls.provenance`) for JSX parent→child composition. Schema rebuild to v37. Enable via `.codemap/config` `synthesis.heuristicCalls: true` (default off). Bundled recipe `calls-including-heuristic`; `call-path` excludes heuristics by default.

- [#162](https://github.com/stainless-code/codemap/pull/162) [`6e50d77`](https://github.com/stainless-code/codemap/commit/6e50d77342938553e1d6d9c2800711950b92ab36) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add two-phase call resolution (`unresolved_calls` staging, `calls.callee_symbol_id` / `callee_resolution_kind`). Schema version 36 — existing indexes rebuild on next `codemap` run.

### Patch Changes

- [`7b0406a`](https://github.com/stainless-code/codemap/commit/7b0406a9eae183d4d3220206a2a6296dc7e9e938) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Ship the apply substrate: recipe-driven `codemap apply` for stale imports, deprecated migrations, import-source moves, JSX prop renames, and scoped `rename-preview` (`define_in` homonyms). Add `--rows`, `--diff-input`, fixpoint `--until-empty`, optional `--commit`, `auto_fixable`/`--force`, and `apply.autoApplyRecipes` allowlist. MCP/HTTP twins: `apply`, `apply_rows`, `apply_diff_input`.

## 0.9.5

### Patch Changes

- [#160](https://github.com/stainless-code/codemap/pull/160) [`b1e3d58`](https://github.com/stainless-code/codemap/commit/b1e3d5841cccf90003105bb57984475549565557) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add CLI twins for MCP query composers and resources so shell-only consumers get the same JSON payloads: `codemap query batch`, `trace`, `explore`, `node`, `file`, `schema`, `symbols`, and `context --include-snippets`.

## 0.9.4

### Patch Changes

- [#158](https://github.com/stainless-code/codemap/pull/158) [`e8ea640`](https://github.com/stainless-code/codemap/commit/e8ea64077028951b7c9d024e7f81d3f16de07fc5) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap agents init --targets` and `--link-mode` for non-interactive IDE wiring. Combine with `--mcp` to write MCP config only for selected integrations (e.g. Cursor + Copilot without Continue/Cline). Mutually exclusive with `--interactive`.

## 0.9.3

### Patch Changes

- [#156](https://github.com/stainless-code/codemap/pull/156) [`ae4a143`](https://github.com/stainless-code/codemap/commit/ae4a143ae0301f8750333feb5f386ff3479202a6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --mcp` now includes `--root ${workspaceFolder}` in the VS Code / Copilot MCP config (`.vscode/mcp.json`), same as Cursor. Re-run `codemap agents init --mcp` to upgrade an existing `.vscode/mcp.json` from older init output (or `--interactive` and select Copilot only).

## 0.9.2

### Patch Changes

- [#152](https://github.com/stainless-code/codemap/pull/152) [`150c6c6`](https://github.com/stainless-code/codemap/commit/150c6c62e9a304e72deac5dc1b5610174cf059bb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Adaptive snippet budgets for `trace`, `explore`, and `node` scale with indexed file count when `budget_chars` is omitted (explicit override unchanged). `explore` also applies adaptive row limits internally (no transport override).

- [#155](https://github.com/stainless-code/codemap/pull/155) [`450ca2e`](https://github.com/stainless-code/codemap/commit/450ca2ec29765f9ebb4f83463171591873958364) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init` is safer on re-run: IDE mirrors sync bundled template paths only; `--force` overwrites IDE mirrors only when they carry `codemap-init:managed` or match the legacy mirror heuristic (pre-marker bundled copies); invalid MCP JSON shapes are rejected instead of reset (even with `--force`).

- [#149](https://github.com/stainless-code/codemap/pull/149) [`41a4184`](https://github.com/stainless-code/codemap/commit/41a418405b182a3f98cce22cd4ce8153969d1e3f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `index_freshness` metadata on `context`, MCP tool responses, HTTP headers, and boot stderr warnings so agents can detect commit drift, pending watcher sync, and disk-ahead-of-index states before trusting structural queries.

- [#154](https://github.com/stainless-code/codemap/pull/154) [`1bcca3a`](https://github.com/stainless-code/codemap/commit/1bcca3a64ed4d1034358fc4f9c2505cf71bae45d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap agents init --mcp` writes PM-aware MCP spawn commands (e.g. `npx codemap`, `pnpm exec codemap`, `yarn exec codemap`, `bunx codemap`, or dlx `@stainless-code/codemap@latest`) instead of assuming global `codemap` on PATH.

- [#153](https://github.com/stainless-code/codemap/pull/153) [`048278b`](https://github.com/stainless-code/codemap/commit/048278bca5e13dbcf8f130e082a190ebcd574046) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - MCP session lifecycle hygiene: stdio disconnect detection (stdin EOF, stdout EPIPE, parent-PID poll) with graceful watcher shutdown on client exit; HTTP `serve --watch` refcount-gates the watcher per request (5s release grace, `/health` excluded). No MCP idle shutdown.

- [#151](https://github.com/stainless-code/codemap/pull/151) [`e717652`](https://github.com/stainless-code/codemap/commit/e71765247b2227cb45442674932869078981a029) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Rich `context` bootstrap: `start_here` with intent-ranked recipe cards, inline index summary, budget-capped hub leaders with export signatures (adaptive caps by repo size), debug-biased marker samples, and optional `include_snippets` on MCP/HTTP `context` (no-op when `compact: true`). Legacy `hubs` keeps the bundled `fan-in` recipe default limit; prefer `start_here.hub_leaders` for signatures.

## 0.9.1

### Patch Changes

- [#146](https://github.com/stainless-code/codemap/pull/146) [`7afc9eb`](https://github.com/stainless-code/codemap/commit/7afc9eba451720ae463dd0567eef71ac4e500bda) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix `codemap --full` (and other worker-pool parses) appearing to hang ~120s after stats print — clear parse timeout timers when workers respond instead of leaving orphaned `setTimeout` handles on the event loop.

## 0.9.0

### Minor Changes

- [#129](https://github.com/stainless-code/codemap/pull/129) [`6648add`](https://github.com/stainless-code/codemap/commit/6648add30205e1d07cf0c778a9d1332fd583fd43) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add cross-process index lock with `codemap unlock`, and append parse failures to `<state-dir>/errors.log`.

- [#130](https://github.com/stainless-code/codemap/pull/130) [`f5374b8`](https://github.com/stainless-code/codemap/commit/f5374b8519135066ce7271837d65bb0547c0c53d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add per-file parse timeouts with worker recycle during full and incremental indexing; failures log to errors.log and appear in the index summary.

### Patch Changes

- [#132](https://github.com/stainless-code/codemap/pull/132) [`8a1de53`](https://github.com/stainless-code/codemap/commit/8a1de53ae978b2d038fdc355917391be416a5fe2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `affected-tests` recipe and `codemap affected` CLI for reverse-dependency test selection from changed files.

- [#135](https://github.com/stainless-code/codemap/pull/135) [`c4b4b36`](https://github.com/stainless-code/codemap/commit/c4b4b3686c5c34d686f5f128dbab3360cd04a478) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `codemap agents init --mcp` — project-level MCP config for Cursor, Claude Code, VS Code, Continue, Cline, Amazon Q (workspace `.amazonq/default.json` + legacy `.amazonq/mcp.json`), and Gemini CLI (Windsurf when that integration is selected), with idempotent JSON merge and Claude `mcp__codemap__*` permissions.

- [#138](https://github.com/stainless-code/codemap/pull/138) [`829075c`](https://github.com/stainless-code/codemap/commit/829075cc13a4241718935c2ec724addfa9928e3b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add field-qualified symbol discovery on `codemap show --query` and MCP/HTTP `show` / `snippet` via a `query` argument (`kind:`, `name:`, `path:`, `in:` + optional free text). Includes parameterized SQL engine, optional FTS join, `--print-sql` Moat-A transparency, and `{matches, disambiguation?, warning?}` envelope parity across CLI, MCP, and HTTP.

- [#124](https://github.com/stainless-code/codemap/pull/124) [`04c4aa7`](https://github.com/stainless-code/codemap/commit/04c4aa738c83dc612cc7cff6c96c5fd95e01ecdf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Honor `--state-dir` for project recipes; populate `function_params.owner_kind`; register MCP `files`/`symbols` resource templates with optional `?in=` filter; watcher fixes for custom state dirs.

- [#133](https://github.com/stainless-code/codemap/pull/133) [`386ffa6`](https://github.com/stainless-code/codemap/commit/386ffa663d2dbb94b16d07c85c6cdf91f04e5b4e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add MCP/HTTP `affected` tool — same preprocessor as `codemap affected`, composes the `affected-tests` recipe. Respects `CODEMAP_MCP_TOOLS` allowlist.

- [#126](https://github.com/stainless-code/codemap/pull/126) [`ed4ca6b`](https://github.com/stainless-code/codemap/commit/ed4ca6bc4d2feab67901079951d3077ca405c588) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add MCP initialize server instructions (tool-selection playbook) and `CODEMAP_MCP_TOOLS` env for subset tool registration.

- [`ee9f6b2`](https://github.com/stainless-code/codemap/commit/ee9f6b240cfd7fddae5990ad54a87bad2fd7343c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Bump `oxc-parser` to ^0.133.0 and `@typescript/native-preview` to the latest 7.0 dev build.

- [`9fa1e9d`](https://github.com/stainless-code/codemap/commit/9fa1e9d54420aef044c97a6e157c46be4ac10e17) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Pin runtime and dev dependencies to exact versions in `package.json` (drop carets) and refresh `bun.lock`. Dev tooling: `oxfmt` 0.52, `oxlint` 1.67, `@typescript/native-preview` 20260526. Oxlint 1.67 drops a redundant escape in `show-search-mode.ts` glob regex (no behavior change).

- [#131](https://github.com/stainless-code/codemap/pull/131) [`a8cf25b`](https://github.com/stainless-code/codemap/commit/a8cf25ba787312224e7dfe0ca1945c45dae51285) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `call-path` and `symbol-neighborhood` query recipes for cycle-safe call-graph tracing and bidirectional symbol exploration.

- [#143](https://github.com/stainless-code/codemap/pull/143) [`e475d20`](https://github.com/stainless-code/codemap/commit/e475d204d1168529ffaa7963881ec5f1f89cf90c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix type heritage resolve edge cases: default-import bases, re-export barrel incremental scope, homonym dedupe in ancestor walks, and `(expression)` complex extends handling.

- [#142](https://github.com/stainless-code/codemap/pull/142) [`a085ec6`](https://github.com/stainless-code/codemap/commit/a085ec6217f261b2d451c26dc893b4e6c88be9b4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `type_heritage` substrate and rewire `type-ancestors` / `type-descendants` recipes to JOIN indexed heritage edges instead of parsing `symbols.signature`.

- [#141](https://github.com/stainless-code/codemap/pull/141) [`bd5a1fa`](https://github.com/stainless-code/codemap/commit/bd5a1fa99feceb5d35e470f8ef63c047fde7e4b9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add `type-ancestors` and `type-descendants` query recipes for extends/implements hierarchy walks (backed by the `type_heritage` substrate after [#142](https://github.com/stainless-code/codemap/issues/142)).

- [#127](https://github.com/stainless-code/codemap/pull/127) [`4318cc4`](https://github.com/stainless-code/codemap/commit/4318cc4694e5af6157842d864bc9075617d26af9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Add WSL watch policy (auto-disable on `/mnt/*` mounts) and opt-in git hooks for background incremental index when the watcher is off.

## 0.8.0

### Minor Changes

- [#107](https://github.com/stainless-code/codemap/pull/107) [`f24f8b6`](https://github.com/stainless-code/codemap/commit/f24f8b6d1b531d4425664f6f1aca506bd11cfd6c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Substrate tiers 1–6 remainder (excludes C.9 / `files.is_entry`). **Schema bump** `SCHEMA_VERSION` 27 → **34** — first run after upgrade auto-rebuilds `.codemap/index.db` via the existing version-mismatch path.

  **Tier 1 — call + import precision**

  - `calls.{args_count,is_method_call,is_constructor_call,is_optional_chain}`; constructor vs call dedup key fix
  - `symbols.{return_type,is_async,is_generator}`
  - Side-effect `import_specifiers` rows (`kind='side-effect'`) + `import_id` FK to `imports`

  **Tier 2 — bindings**

  - `bindings.resolution_kind='re-exported'` when resolution walks a re-export chain

  **Tier 3 — JSX**

  - New tables `jsx_elements` / `jsx_attributes`; extractor with per-file parent linking post-pass

  **Tier 5 — behavioral**

  - New tables `async_calls`, `try_catch`, `decorators`, `jsdoc_tags`; context stack for `in_loop` / `in_try`

  **Tier 6 — module graph (no entry points)**

  - `dynamic_imports` table + extractor
  - Post-pass `files.is_barrel` and parse-time `files.has_side_effects`

  **Recipes + goldens:** `find-call-sites` (extended), `find-async-functions`, `find-dynamic-imports`, `find-barrel-files`, `find-side-effect-files`, `find-re-exported-bindings`, `find-side-effect-imports`, `find-jsx-usages`, `find-await-in-loop`, `find-swallowed-errors`, `find-decorator-usage`, `find-throws-jsdoc`, plus golden coverage for `fan-out-sample` / `fan-out-sample-json` and substrate regression tests.

  **Read-only CLI hardening:** `printQueryResult` (ad-hoc `codemap query "<SQL>"`) now sets `PRAGMA query_only = 1`, closing the last gap vs `queryRows` / `executeQuery` ([#107](https://github.com/stainless-code/codemap/issues/107)).

  **Out of scope:** C.9 plugin layer (`files.is_entry`, reachability-from-entry); tiers 7–13.

  **Migration:** No in-place DDL — rebuild on schema mismatch preserves user-data tables (`coverage`, `query_baselines`, `recipe_recency`). Re-run `codemap --full` (or any index) after upgrade.

### Patch Changes

- [#118](https://github.com/stainless-code/codemap/pull/118) [`665c19a`](https://github.com/stainless-code/codemap/commit/665c19a547b06855d643d6037702475292fd98c1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Reject apply targets that are symlinks so phase-2 rename cannot replace a link with a regular file.

- [#117](https://github.com/stainless-code/codemap/pull/117) [`5ee5f2e`](https://github.com/stainless-code/codemap/commit/5ee5f2ecf8c41cffc8094e54e4e52b6c2052149b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fail benchmark reindex runs when the spawned indexer exits non-zero instead of recording misleading timings.

- [#109](https://github.com/stainless-code/codemap/pull/109) [`02a628f`](https://github.com/stainless-code/codemap/commit/02a628f2db0d88949fc1400b43c8069d8ee1acc4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Validate `codemap --files` operands before indexing starts.

- [#110](https://github.com/stainless-code/codemap/pull/110) [`7767a97`](https://github.com/stainless-code/codemap/commit/7767a975e72ce76a413c8a840c69418d9a5d807e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Validate `VERSION` output in `detect-pm` before writing GitHub Actions outputs.

- [#112](https://github.com/stainless-code/codemap/pull/112) [`ec31949`](https://github.com/stainless-code/codemap/commit/ec319495500bdaed0e538dd2b8b52a465ba4a108) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Harden apply and diff-json path containment against traversal outside the project root.

- [#123](https://github.com/stainless-code/codemap/pull/123) [`54ad25a`](https://github.com/stainless-code/codemap/commit/54ad25a380b2d85760bef07319dd172036a3d0d4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix high-severity bugs (describe.each parent stack, git porcelain -z paths, CLI symlink entry, pr-comment TTY stdin), medium bugs (changed-since -z paths, perf baseline RUNS guard, qualified typeof, decorator args_text, for-of binding refs, HTTP body drain, benchmark regex validation, jsx INSERT RETURNING id, sqlite stmt cache on close), and low bugs (CLI parse guards, incremental delete transaction, apply summary.files, extension case, pnpm # paths, coverage db.transaction, impact walk delimiter, worker errors, pointer dedup, benchmark readAll visibility).

- [#114](https://github.com/stainless-code/codemap/pull/114) [`ae54ce0`](https://github.com/stainless-code/codemap/commit/ae54ce0d754bdb1455f9b16d59eed6b6f7fa9d2e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix diff preview deletions, config empty-array overrides, resolver path containment, impact call-site selection, and FTS cleanup on file delete.

- [#122](https://github.com/stainless-code/codemap/pull/122) [`4e191ba`](https://github.com/stainless-code/codemap/commit/4e191bacceeda7fe463f2a2020b83c1bc4b6ddc1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Run full `check` (not build-only) in `prepublishOnly` so npm publish cannot skip tests or typecheck.

- [#113](https://github.com/stainless-code/codemap/pull/113) [`126066d`](https://github.com/stainless-code/codemap/commit/126066d2f53129915b993fa81b7d3d2685d25cf1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Reject opaque `Origin: null` in `codemap serve` CSRF checks.

- [#120](https://github.com/stainless-code/codemap/pull/120) [`17dcbd1`](https://github.com/stainless-code/codemap/commit/17dcbd150fead9033eeb1cd0d3458733836c6dfd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Reject unexpected arguments on `codemap skill` and `codemap rule` instead of silently printing bundled content.

- [#119](https://github.com/stainless-code/codemap/pull/119) [`cf0532b`](https://github.com/stainless-code/codemap/commit/cf0532b4d4b955ee089ec9cb7f1e55129bcc816a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Print symbol signature in `codemap snippet` terminal output, matching `codemap show` and the documented contract.

- [#116](https://github.com/stainless-code/codemap/pull/116) [`a444c40`](https://github.com/stainless-code/codemap/commit/a444c4006e64a0b92edc5404ce0833d6d39d0f67) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix V8 coverage ingest so innermost-wins applies across all FunctionCoverage entries in a script, not per-function iteration order.

- [#115](https://github.com/stainless-code/codemap/pull/115) [`eb18750`](https://github.com/stainless-code/codemap/commit/eb18750762d2a725c7d7289fd197b7fec75c0f44) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix watcher priming race, parse-worker stat errors, incremental rename cleanup, and several indexer extractor gaps (scopes, references, tests.each, process.env, CSS imports).

- [#121](https://github.com/stainless-code/codemap/pull/121) [`f5d013c`](https://github.com/stainless-code/codemap/commit/f5d013cda1d1a71a544130e8c759d1e50a72950b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Reject malformed `CODEMAP_PARSE_WORKERS` values (e.g. `2abc`, `1.5`) instead of silently truncating with `parseInt`.

## 0.7.5

### Patch Changes

- [#96](https://github.com/stainless-code/codemap/pull/96) [`cc8daed`](https://github.com/stainless-code/codemap/commit/cc8daed3194ce8468e60c8702a630dcd24b6fac3) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Performance: full-rebuild wall down ~21% on small trees and ~18% on a real-world ~2k-file external corpus.** Headline contributor: `collectFiles` switched to a single `tinyglobby` call with `ignore` patterns (collect_ms -93%, file set bit-identical via `followSymbolicLinks: false`). Bindings/cycles/re-exports phase now keeps the bulk-INSERT PRAGMA-OFF window open through full rebuild (bindings_ms -33% on the 2k corpus). Plus `query_batch` single connection, incremental double-read kill, shared `countLines` helper, `stmtCache` placeholder memo, SQLite `busy_timeout`, adapter `Map` lookup, byte-order sort, FTS5 batched delete, and `getAllFileHashes` hoist.

  **Instrumentation:** `IndexPerformanceReport` now surfaces `bindings_ms`, `module_cycles_ms`, `re_export_chains_ms` (previously rolled into `total_ms` with no breakdown). Set `CODEMAP_PERFORMANCE_JSON=<path>` to dump the report as JSON post-run (no new CLI flag added).

  **Knobs:** `CODEMAP_PARSE_WORKERS=N` (clamped `[1, 32]`) overrides the default `max(2, min(cpus, 6))` worker count. `bun run check:perf-baseline` + a non-blocking CI job (`📈 Perf baseline (self-index)`) guard against per-phase regressions vs `fixtures/benchmark/perf-baseline.json`; `CODEMAP_PERF_RUNS` / `CODEMAP_PERF_REGRESSION_PCT` / `CODEMAP_PERF_NOISE_FLOOR_MS` tune the checker.

  **Behavior change (correctness hardening):** `queryRows` (the implementation behind `Codemap.query()`, `codemap apply` recipe SQL execution, and `bun run test:golden`) now sets `PRAGMA query_only = 1` to mirror `executeQuery`'s read-only enforcement. DML / DDL slipping through these paths now errors at SQLite instead of mutating the database. All these call sites are contractually read-only; this turns a contract into an enforceable boundary. Anyone who relied on undocumented mutation through `Codemap.query("DELETE FROM ...")` would now get an error — but that was always API abuse. (Ad-hoc CLI SQL via `printQueryResult` was a separate path; it gained the same guard in **0.8.0** — see that release entry.)

  Full design context: `docs/plans/perf-triangulation-rollout.md` (synthesis + execution rollout of 5 independent perf/architecture audits authored 2026-05-17).

## 0.7.4

### Patch Changes

- [#93](https://github.com/stainless-code/codemap/pull/93) [`d92b917`](https://github.com/stainless-code/codemap/commit/d92b9170a3f69c99b72e48a516e5d2f197689bdc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Fix: project recipes (`<root>/.codemap/recipes/<id>.sql`) are now visible via the CLI.**

  `parseQueryRest` validates `--recipe <id>` / `--recipes-json` / `--print-sql <id>` BEFORE `runQueryCmd` calls `bootstrapCodemap`, so the recipe registry hit `getProjectRoot()` pre-init, the throw was silently caught, and the loader fell back to bundled-only. The MCP and HTTP transports always bootstrap before reaching the loader, so project recipes worked there throughout — only the CLI path was affected.

  Fix is surgical:

  - New `setQueryRecipesProjectRoot(root)` API in `application/query-recipes.ts` — caller-supplied root takes precedence over the runtime config (which isn't initialised yet during argv parse).
  - `cli/main.ts` calls it once right after `parseBootstrapArgs` returns `root`, so every subsequent verb (parser-side and post-bootstrap) sees the same value.

  Single source of truth: the override is the same root `bootstrapCodemap` resolves to — no parallel walk-up heuristic, no new env var, no second resolution path. The registry cache invalidates when the override changes.

  Adds regression tests (`query-recipes.pre-bootstrap.test.ts`) exercising the override-only path (no `initCodemap`) plus a dogfood project recipe (`.codemap/recipes/src-deprecated.sql`) that scopes the bundled `deprecated-symbols` audit to `src/` only — useful for codemap's own deprecation lifecycle, and a permanent regression case against this bug recurring.

  Consumers with project recipes authored on 0.6.x–0.7.2 didn't need to wait — recipes worked via MCP / HTTP throughout. After upgrading, the CLI auto-picks them up.

## 0.7.3

### Patch Changes

- [#91](https://github.com/stainless-code/codemap/pull/91) [`82bca4b`](https://github.com/stainless-code/codemap/commit/82bca4b4732ab90a32b140f740ee5d4a97b04379) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Slim the auto-generated `<state-dir>/.gitignore` header for consumer clarity:

  - Drop the internal function-name reference (`ensureStateGitignore`) — consumers can't look it up.
  - Drop the "Rule 9 analogue" / "bump alongside any new cache" line — it was guidance for codemap contributors, leaking into every consumer's checkout.
  - Reframe "blacklist" / parenthetical mention of tracked files in plainer language.

  Existing two-line header (`# codemap-managed — edits will be overwritten by ensureStateGitignore.` / `# Blacklist of generated artifacts...`) becomes:

  ```
  # Managed by codemap — overwritten on next run.
  # Generated artifacts only; user-authored config (config.*, recipes/) stays tracked.
  ```

  **One-time rewrite on consumer side.** The reconciler matches the canonical body via exact string comparison, so every consumer's next `codemap` run rewrites `<state-dir>/.gitignore` to the new shape (no entries change — only the comment lines). Harmless; the blacklist entries (`index.db`, `index.db-shm`, `index.db-wal`, `audit-cache/`) are unchanged.

## 0.7.2

### Patch Changes

- [#89](https://github.com/stainless-code/codemap/pull/89) [`6e53458`](https://github.com/stainless-code/codemap/commit/6e5345868c3b5d64c97fc6a7cf8b44cd5951f041) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap audit --base <ref>` now materialises the sha-keyed cache via `git archive | tar -x` instead of `git worktree add`.** The cache entry at `.codemap/audit-cache/<sha>/` is a plain extracted tree with no `.git` pointer file and no registered git worktree, so:

  - `git clean -xdf` sweeps it without needing `-ff` (which used to also nuke unrelated nested repos).
  - Plain `rm -rf` works — no more dangling registrations under `<repo>/.git/worktrees/` that needed `git worktree prune`.

  All other invariants preserved: cache path layout, hit detection (`<sha>/.codemap/index.db` exists), atomic populate (per-pid temp + POSIX `rename`), LRU eviction (5 entries / 500 MiB), error code names (`worktree-add-failed` etc. kept for API stability — external consumers discriminate on `code`, not the underlying primitive).

  Also: the cache reindex now stamps `meta.last_indexed_commit` with the resolved sha directly instead of shelling out to `git rev-parse HEAD` inside the cache dir — silences a `fatal: not a git repository` stderr line that older revisions leaked.

  **Migration** — existing consumers with `.codemap/audit-cache/<sha>/` worktrees from earlier versions can run `git worktree prune` once after upgrade to clear dangling registrations. The registrations are inert when the path is gone, so skipping the prune is harmless.

## 0.7.1

### Patch Changes

- [`904e4a5`](https://github.com/stainless-code/codemap/commit/904e4a538baff6c18c2dc3af5cf154d35129a796) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Two skill / docs clarifications that ship in the live-served skill (`codemap skill` / `codemap://skill` / `GET /resources/<encoded-skill-uri>`):

  - **`parent_name` vs `scope_local_id`** ([#86](https://github.com/stainless-code/codemap/pull/86)). `parent_name` is the nearest _named_ enclosing scope — it walks past anonymous arrows / IIFEs / callbacks, so `parent_name IS NULL` matches **both** true module-scope symbols and symbols inside top-level anonymous IIFEs. For a strict "module-scope only" filter use `scope_local_id = 0`. `docs/architecture.md` `symbols.parent_name` column doc + `40-query-patterns.md` mutability example updated accordingly.

  - **`imports.source` vs `imports.resolved_path`** ([#87](https://github.com/stainless-code/codemap/pull/87)). The single most common cause of empty `imports` result sets on alias-using codebases (TS `paths`, Webpack / Vite aliases, Node subpath imports `#internal/…`, monorepo workspaces) is picking the wrong column. The skill now explicitly teaches: filter `source` for "via alias / package name", filter `resolved_path` for "via on-disk path", and `WHERE resolved_path IS NULL` for "external packages only".

  No schema change, no CLI / API change. Patch bump; existing `.codemap/index.db` unaffected.

## 0.7.0

### Minor Changes

- [#84](https://github.com/stainless-code/codemap/pull/84) [`e003218`](https://github.com/stainless-code/codemap/commit/e0032189620fb8cea16cb7921c87d5530d8403f1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `symbols.kind` distinguishes `const` / `let` / `var` instead of collapsing all three into `'const'`. Schema bump `SCHEMA_VERSION` 26 → 27 — first run after upgrade auto-rebuilds `.codemap/index.db` via the existing version-mismatch path; consumer queries see the new values immediately.

  **What changes:**

  - `let x = 1` now emits `kind = 'let'` + `signature = 'let x'`.
  - `var y = 2` now emits `kind = 'var'` + `signature = 'var y'`.
  - `const z = 3` unchanged (`kind = 'const'` + `signature = 'const z'`).
  - Destructuring patterns inherit the declaration keyword: `let { a, b } = obj` → both `a` and `b` are `kind = 'let'`.
  - `for (let x of arr) { ... }` body bindings inherit the keyword (`kind = 'let'`).
  - Arrow / function init still wins over the keyword: `const handler = () => 1` and `let handler = () => 1` both emit `kind = 'function'`.

  **Breaking — but pre-v1 the breakage IS the fix.** Any query that filtered `WHERE kind = 'const'` to mean "all variable bindings" was silently over-matching every `let` and `var`. Post-upgrade the filter is precise; queries that wanted the over-match should widen to `WHERE kind IN ('const', 'let', 'var')`. Affected paths in this PR: the `40-query-patterns.md` const-values example (now demonstrates the precise filter + adds two new patterns that depend on it — "lets that should be const" and "consts that get illegally written"), and `find-write-sites.md` prose where the recipe's documented JOIN trick now works as described.

  Mutability filters that finally work:

  ```sql
  -- bindings declared `let` but never reassigned — candidates to tighten to `const`
  SELECT s.name, s.file_path, s.line_start FROM symbols s
  WHERE s.kind = 'let'
    AND NOT EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.name = s.name
        AND r.file_path = s.file_path
        AND r.is_write = 1
        AND r.line_start > s.line_start
    );

  -- `const`s that get reassigned anyway (TypeScript usually catches it; queryable here for completeness)
  SELECT s.name, s.file_path, s.line_start FROM symbols s
  JOIN "references" r ON r.name = s.name AND r.file_path = s.file_path
  WHERE s.kind = 'const' AND r.is_write = 1 AND r.line_start > s.line_start;
  ```

  `find-symbol-by-kind` recipe params updated to enumerate the new values explicitly.

  **`file_metrics` keyword counts populate too** — `let_count` / `const_count` / `var_count` were previously hardcoded to `0` (`// let/const/var distinction not yet tracked` per the in-source TODO). They now reflect the actual per-file counts. `docs/architecture.md` § `file_metrics` drops the "Reserved (parser-keyword variant TBD)" notes.

## 0.6.1

### Patch Changes

- [#82](https://github.com/stainless-code/codemap/pull/82) [`8e8aae0`](https://github.com/stainless-code/codemap/commit/8e8aae08b6163be3c9c73966908e55201461aa4b) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix `resolveBundledRecipesDir()` path resolution — the 40 bundled recipes were unreachable at runtime in 0.6.0's published artifact. The resolver had one extra `..` segment relative to where the bundler emits the dist chunk; `bunx codemap query --recipes-json` returned `[]` and `bunx codemap query --recipe <id>` rejected every bundled id with `unknown recipe`.

  The fix derives the bundled-recipes path off `resolveAgentsTemplateDir()` (same pattern used by `resolveAgentContentDir()`) so a single resolver handles both source-mode (`bun src/index.ts`) and dist-mode (`node dist/index.mjs`) without environment-specific branching — every chunk lands flat in `dist/` regardless of the source file's nested depth.

  Discovered by a downstream consumer immediately after `bun install @stainless-code/codemap@0.6.0`. Regression guard: new `src/application/query-recipes.dist.test.ts` asserts `existsSync(resolveBundledRecipesDir())` + catalog populates; CI gains a `node dist/index.mjs query --recipes-json` smoke step that exits non-zero on an empty catalog.

## 0.6.0

### Minor Changes

- [#80](https://github.com/stainless-code/codemap/pull/80) [`7c3ba71`](https://github.com/stainless-code/codemap/commit/7c3ba71381fb43e07c61fc5e70dda472b4ff7602) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap skill` / `codemap rule` — live-served agent content. Consumer-disk `.agents/skills/codemap/SKILL.md` and `.agents/rules/codemap.md` are now **thin pointer files** (~16-22 lines); the full content is served live by the installed binary, so `bun update @stainless-code/codemap` automatically refreshes what agents see without re-running `agents init`.

  **Three transports, one engine:**

  - **CLI:** `codemap skill` / `codemap rule`
  - **MCP:** resources `codemap://skill` / `codemap://rule`
  - **HTTP:** `GET /resources/{encoded-uri}` against `codemap serve`

  All three resolve through the same `assembleAgentContent(kind)` function. MCP and HTTP share a lazy per-process cache.

  **Section assembler with `*.gen.md` renderers:** `templates/agent-content/<kind>/*.md` files concatenate in lexical name order. Files ending in `.gen.md` route through `RENDERERS` in `src/application/agent-content.ts` — today, `20-recipes.gen.md` regenerates the recipe catalog from `listQueryRecipeCatalog()` on every fetch, and `30-schema.gen.md` regenerates table DDL from `createTables()`. Adding a recipe under `templates/recipes/` or a column in `src/db.ts` now surfaces in the served skill automatically with **zero template edits**.

  **Pointer protocol + staleness detection:** every consumer-disk pointer carries `<!-- codemap-pointer-version: N -->`. On startup, codemap scans the consumer's `.agents/{skills/codemap/SKILL,rules/codemap}.md`; if the stamp is `< EXPECTED_POINTER_VERSION` (or absent on a fat legacy file > 50 lines), a one-line stderr nag prints with the fix command (`codemap agents init --force`). Warning is stderr-only so `codemap skill > file.md` stays clean.

  **Rule trimmed to priming surface:** the always-on rule shrank from 248 → 102 lines (~70% token reduction per turn) — STOP banner + trigger patterns table + top-11 quick reference queries + pointer to the skill for full reference. CLI command table / MCP narrative / audit + apply detail moved into the skill where they belong (on-demand, not every-turn).

  **Migration:** existing consumers re-run `codemap agents init --force` to swap their fat `.agents/` files for the new pointer templates (the staleness nag prompts them on first invocation).

- [#78](https://github.com/stainless-code/codemap/pull/78) [`84f9b97`](https://github.com/stainless-code/codemap/commit/84f9b97d332fcc0174b6231d318921dd8999f7a1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap apply <recipe-id>` — substrate-shaped fix executor over the existing `--format diff-json` row contract. The recipe SQL describes the transformation (`{file_path, line_start, before_pattern, after_pattern}` rows); codemap is the executor. Floor "No fix engine" preserved — codemap doesn't synthesise edits, it only executes the hunks the recipe row described.

  **Three transports, one engine:**

  - **CLI:** `codemap apply <recipe-id> [--params k=v[,k=v]] [--dry-run] [--yes] [--json]`
  - **MCP tool:** `apply` (registered alongside `impact` / `show` / `snippet`)
  - **HTTP:** `POST /tool/apply`

  All three dispatch the same pure `applyDiffPayload` engine in `application/apply-engine.ts`.

  **Decisions worth knowing (Q1–Q10 locked in `docs/plans/codemap-apply.md`, lifted into `docs/architecture.md § Apply wiring` on this PR):**

  - **Apply-by-default, `--dry-run` opts into preview.** Verb-name semantics + `git apply` / `terraform apply` precedent.
  - **Per-recipe-run all-or-nothing (Q2 (c)).** Phase 1 validates every row first; any conflict aborts phase 2 entirely before any file is touched. Cross-file invariants matter — `rename-preview` produces a definition row + N import rows, and partial application leaves the project syntactically broken.
  - **Scan-and-collect conflicts (Q3 (b)).** Phase 1 walks every row and collects all conflicts in one pass — better remediation UX than fail-fast.
  - **TTY prompt + `--yes` gate (Q6 (a)).** Interactive contexts (TTY) get a `Proceed? [y/N]` prompt with default-N; non-interactive contexts (CI / agents / MCP / HTTP) require `--yes` (or `yes: true`) explicitly. `--dry-run` + `--yes` mutually exclusive.
  - **Substring match per row, single-line (Q8 (a)).** Mirrors `buildDiffJson`'s contract verbatim — `actual.includes(before_pattern)` + `actual.replace(before, after)` with `$`-pre-escape per `String.prototype.replace`'s GetSubstitution rule. Exemplar: `templates/recipes/rename-preview.sql` emits `before_pattern = old_name` (the bare identifier). When `before_pattern` appears more than once on the line (e.g. `const foo = foo();`), only the leftmost is replaced — same shape `--format diff` previews; recipe authors normalise their SQL if they need a different occurrence.
  - **Path-containment guard.** Every `file_path` is rejected with a `path escapes project root` conflict if it's absolute or if `path.resolve(projectRoot, file_path)` lands outside the project root. Defends the CLI + MCP + HTTP write paths against malicious or malformed recipe rows.
  - **Overlap detection.** Two rows targeting the same `(file_path, line_start)` are rejected with a `duplicate edit on same line` conflict during phase 1. Without it, the second row's substring assertion would fail mid-phase-2 (after earlier files in alphabetical order had already been renamed) — that would leave the project in a partial-write state and violate Q2 (c).
  - **Atomic per-file writes via temp + rename.** Sibling `<file>.codemap-apply-<rand>.tmp` then `renameSync` — POSIX-atomic so concurrent readers see either pre-rename or post-rename content, never a torn write.
  - **Q7 idempotency (conflict-only path).** Re-running on already-applied code reports `line content drifted` with `actual_at_line` showing the post-rename content; user re-runs `codemap` to refresh the index → next run produces 0 rows → vacuous clean apply.
  - **Single envelope shape across modes (Q5).** `{mode, applied, files, conflicts, summary}` — same shape for `dry-run` and `apply`; consumers pattern-match on `mode` + `applied`.
  - **No SARIF / annotations.** Apply is a write action, not a findings list.

  **Boundary discipline (Q10):** only `cli/cmd-apply.ts` + `application/tool-handlers.ts` may import the apply engine — re-runnable kit at `docs/architecture.md § Boundary verification — apply write path`.

  Plan: PR [#77](https://github.com/stainless-code/codemap/issues/77) (merged). Implementation: this PR.

- [#79](https://github.com/stainless-code/codemap/pull/79) [`ec91bdf`](https://github.com/stainless-code/codemap/commit/ec91bdfb8f9eea5c0c4011a491f5656afef6175e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap-richer-index` — substrate extraction across 12 tiers. **Schema bump** (`SCHEMA_VERSION` 10 → 26) — first run after upgrade rebuilds `.codemap/index.db` from source.

  **10 new substrate tables**: `import_specifiers`, `scopes`, `references`, `bindings`, `function_params`, `file_metrics`, `re_export_chains`, `module_cycles`, `runtime_markers`, `test_suites`.

  **Column additions**: `symbols.{name_column_start, name_column_end, scope_local_id, body_line_count, param_count, nesting_depth}` · `calls.{line_start, column_start, column_end}` · `exports.{is_re_export, line_start, line_end, column_start, column_end}` · `markers.{column_start, column_end}`.

  **12 new recipes**: `find-references` · `find-symbol-references` · `find-write-sites` · `find-by-param-type` · `large-functions` · `deeply-nested-functions` · `circular-imports` · `barrel-chains` · `find-leftover-console` · `env-var-audit` · `find-skipped-tests` · `tests-by-file`.

  **Architecture**: modular extractor pattern (R.17) splits `parser.ts` into per-tier extractors under `src/extractors/` with a shared `ExtractContext`. Targeted reindex stays sub-100ms; full reindex includes bindings resolution + Tarjan SCC + re-export chain materialisation.

  **Reference precision**: `references` table emits every identifier USE with column-precise positions; `kind='member'` rows distinguish non-computed property access from bindings. Native JSX tags + JSXAttribute names + long-hand object-literal keys are suppressed. `TSQualifiedName` (e.g. `React.ReactNode`) splits into namespace head (`kind='type'`) + member tail (`kind='member'`). Bindings resolver (full-rebuild only) walks same-file scope → imports → globals → unresolved with deduped TypeScript / DOM / Node / ES global sets. Re-export chains followed up to 10 hops with cycle detection.

  **Dependency bumps**: `oxc-parser` 0.127 → 0.130 · `zod` 4.3 → 4.4 (dedupe override added so the MCP SDK keeps a single `$ZodType` identity) · `tsdown` 0.21 → 0.22 (declared `unrun` as devDep to unblock CI build under Node's tsdown binstub).

  **Docs sync**: `docs/architecture.md` § Schema reflects every new table + column; `docs/glossary.md` gains 10 new entries; `docs/golden-queries.md` + `fixtures/golden/` regenerated. Templates (`templates/agents/`) updated with the new schema overview + trigger patterns.

## 0.5.0

### Minor Changes

- [#35](https://github.com/stainless-code/codemap/pull/35) [`119db38`](https://github.com/stainless-code/codemap/commit/119db38670ab007a6367556d844e3c1103dc450e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(mcp): `codemap mcp` — Model Context Protocol server (agent-transports v1)

  Adds the `codemap mcp` top-level command — boots an MCP server over
  stdio so agent hosts (Claude Code, Cursor, Codex, generic MCP clients)
  call codemap as JSON-RPC tools instead of shelling out per query.
  Eliminates the bash round-trip on every agent invocation.

  Surface (one tool per CLI verb plus `query_batch`, all snake_case):

  - `query`, `query_batch`, `query_recipe`, `audit`, `save_baseline`,
    `list_baselines`, `drop_baseline`, `context`, `validate`
  - Resources: `codemap://recipes`, `codemap://recipes/{id}`,
    `codemap://schema`, `codemap://skill` (lazy-cached)

  `query_batch` is MCP-only — N statements in one round-trip with
  batch-wide-defaults + per-statement-overrides (items are
  `string | {sql, summary?, changed_since?, group_by?}`). Per-statement
  errors are isolated. `save_baseline` ships as one polymorphic tool
  (`{name, sql? | recipe?}` with runtime exclusivity check) mirroring
  the CLI's single `--save-baseline=<name>` verb.

  Output shape is verbatim from each tool's CLI counterpart's `--json`
  envelope (no re-mapping). Bootstrap once at server boot; tool
  handlers reuse existing engine entry-points (`executeQuery`,
  `runAudit`, etc.) — no duplicate business logic.

  New dep: `@modelcontextprotocol/sdk`.

  HTTP API (`codemap serve`) stays in roadmap backlog; design points
  (tool taxonomy + output shape) are reserved in `docs/architecture.md
  § MCP wiring` so HTTP inherits them when a concrete consumer asks.

- [#74](https://github.com/stainless-code/codemap/pull/74) [`7889fed`](https://github.com/stainless-code/codemap/commit/7889fedfff865dc71accf35169a2d5a7b40681e2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap audit --format <text|json|sarif>` — emit a SARIF 2.1.0 doc directly from the audit envelope, no JSON→SARIF transform step needed. One rule per delta key (`codemap.audit.files-added`, `codemap.audit.dependencies-added`, `codemap.audit.deprecated-added`); one result per `added` row; severity = `warning` (audit deltas are more actionable than per-recipe `note`). Locations auto-detected via the same `file_path` / `path` / `to_path` / `from_path` priority list that `query --format sarif` uses; line ranges (`line_start` / `line_end`) populate the SARIF `region`. Pure output-formatter addition on top of the existing audit envelope; no schema impact.

  `--json` stays as the shortcut for `--format json` (backward-compatible). `--json` + `--format <other>` rejected as a contradiction. `--summary` is a no-op with `--format sarif` (SARIF results are per-row, not counts) and surfaces a stderr warning.

  `removed` rows are intentionally excluded from SARIF output — SARIF surfaces findings to act on, not cleanups. Location-only rows (e.g. files-added has only `path`) get a "new files: src/foo.ts" message instead of the generic "(no message)" fallback.

  This is the first half of Slice 1 from the [GitHub Marketplace Action plan](../docs/plans/github-marketplace-action.md) — independently useful for any CI consumer running `codemap audit` who wants Code Scanning surface without a translation layer; required for the upcoming Marketplace Action's headline default command.

- [#72](https://github.com/stainless-code/codemap/pull/72) [`2c3045d`](https://github.com/stainless-code/codemap/commit/2c3045dda0103fa14bb8bfb27352fc11efa1eec6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(boundaries): config-driven architecture-boundary rules + `boundary-violations` recipe

  Adds the smallest substrate for first-class architecture boundary checks. Schema bump 8 → 9.

  **Configure**

  ```ts
  import { defineConfig } from "@stainless-code/codemap";

  export default defineConfig({
    boundaries: [
      {
        name: "ui-cant-touch-server",
        from_glob: "src/ui/**",
        to_glob: "src/server/**",
      },
    ],
  });
  ```

  `action` defaults to `"deny"` (the only shape v1 surfaces); `"allow"` reserves the slot for future whitelist semantics.

  **Substrate**

  - New config field `boundaries: BoundaryRule[]` on the Zod user-config schema (`src/config.ts`); validated at config-load time.
  - New table `boundary_rules(name PK, from_glob, to_glob, action CHECK IN ('deny','allow'))` (`STRICT, WITHOUT ROWID`) — fully derived from config, dropped on `--full` / `SCHEMA_VERSION` rebuilds and re-filled by the next index pass.
  - New helper `reconcileBoundaryRules(db, rules)` in `src/db.ts`; called from `runCodemapIndex` after `createSchema` so the table tracks config exactly.
  - New runtime accessor `getBoundaryRules()`.

  **Recipe**

  `templates/recipes/boundary-violations.{sql,md}` joins `dependencies` × `boundary_rules` via SQLite `GLOB` and surfaces violating import edges as locatable rows. `--format sarif` and `--format annotations` light up automatically (the recipe aliases `dependencies.from_path` to `file_path`). Use as a CI gate:

  ```bash
  codemap query --recipe boundary-violations --format sarif > findings.sarif
  ```

  **Lockstep**

  - `docs/architecture.md` § Schema gains a `boundary_rules` subsection.
  - `docs/glossary.md` adds `boundaries` / `boundary_rules` / `boundary-violations` entry.
  - `docs/roadmap.md § Backlog` removes the now-shipped item per Rule 2.
  - `templates/agents/rules/codemap.md`, `.agents/rules/codemap.md`, `templates/agents/skills/codemap/SKILL.md`, `.agents/skills/codemap/SKILL.md`, and `README.md` all document the new shape.

  **Tests**

  `src/application/boundary-rules.test.ts` covers schema creation, idempotent reconciliation, CHECK constraint, and the recipe SQL against a synthetic dependency graph. `src/config.test.ts` covers Zod validation including default-action filling and unknown-action rejection.

- [#52](https://github.com/stainless-code/codemap/pull/52) [`fe5a355`](https://github.com/stainless-code/codemap/commit/fe5a3551bb9abd91021a8a0e021cbcd42c44234f) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap audit --base <ref>` — ad-hoc structural-drift audit against any git committish (`origin/main`, `HEAD~5`, `<sha>`, tag, …). Closes the highest-frequency post-watch agent loop: "what changed structurally between this branch and `origin/main`?". Replaces today's 3-step `--baseline` dance (switch branches, reindex, save baselines, switch back) with one verb.

  **Three transports, one engine:**

  - **CLI:** `codemap audit --base <ref> [--<delta>-baseline <name>] [--summary] [--json] [--no-index]`
  - **MCP tool:** `audit` with new `base?: string` arg
  - **HTTP:** `POST /tool/audit` (auto-wired via the existing dispatcher)

  All three dispatch the same pure `runAuditFromRef` engine in `application/audit-engine.ts`.

  **How it works:**

  1. `git rev-parse --verify "<ref>^{commit}"` resolves `<ref>` to a sha (clean error on non-git or unresolvable ref).
  2. Cache lookup at `<projectRoot>/.codemap/audit-cache/<sha>/.codemap.db`. Hit → sub-100ms; miss → continue.
  3. **Atomic populate** — `git worktree add` to a per-pid temp dir + `runCodemapIndex({mode: "full"})` against the worktree's `.codemap.db` + POSIX `rename` claims the final `<sha>/` slot. Concurrent CI matrix runs against the same sha race-safely without lock files (loser's rename fails with EEXIST → falls through to cache hit).
  4. Run each delta's canonical SQL on the cached DB vs the live DB; `diffRows` (existing helper) computes `{added, removed}`.
  5. Compose `AuditEnvelope` with per-delta `base.source: "ref"` (new value) + `base.ref` (user-supplied string) + `base.sha` (resolved).

  **Decisions worth knowing:**

  - **`AuditBase` is now a discriminated union** — existing `{source: "baseline", name, sha, indexed_at}` rows untouched; new `{source: "ref", ref, sha, indexed_at}` arm. Consumers narrowing on `base.source` keep compiling.
  - **Mutually exclusive with `--baseline <prefix>`.** Parser + handler both guard. Per-delta `--<key>-baseline` overrides compose orthogonally with both, so `--base origin/main --files-baseline pre-refactor-files` is valid (mixed sources).
  - **Eviction:** hardcoded LRU 5 entries / 500 MiB; `git worktree remove --force` + `rm -rf` for each victim. Orphan `.tmp.*` dirs older than 10 min get swept on the next cycle. No config knobs in v1; defer to v1.x+ if real consumers ask.
  - **Hard error on non-git projects.** No graceful fallback — there's no meaningful "ref" without git. The other audit modes (`--baseline`, `--<delta>-baseline`) still work without git.
  - **Env hygiene.** All git spawns in `audit-worktree.ts` strip inherited `GIT_*` env vars so a containing git operation (e.g. running codemap from a husky hook) doesn't route worktree calls at the wrong index.

  **Auto-`.gitignore`:** `codemap agents init` now adds `.codemap/audit-cache/` alongside `.codemap.*` so cached worktrees never get committed. `.codemap/recipes/` stays git-tracked.

  Plan: PR [#51](https://github.com/stainless-code/codemap/issues/51) (merged). Implementation: PR [#52](https://github.com/stainless-code/codemap/issues/52).

- [#54](https://github.com/stainless-code/codemap/pull/54) [`1313fc2`](https://github.com/stainless-code/codemap/commit/1313fc2bb5092b175376be4b3db529bed098cece) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `.codemap/` directory consolidation + self-healing files. Every codemap-managed path lives under a single configurable state directory (default `.codemap/`, override via `--state-dir <path>` or `CODEMAP_STATE_DIR`). Cleans up the dual-pattern surface (`<root>/.codemap.db` + `<root>/.codemap/<thing>/`) that's been growing with every cache PR; collapses the user `.gitignore` patching surface to zero.

  **New layout:**

  ```
  <root>/
  └── .codemap/                 ← override via --state-dir / CODEMAP_STATE_DIR
      ├── .gitignore            ← codemap-managed (self-healing); tracked
      ├── config.{ts,js,json}   ← was <root>/codemap.config.*; tracked
      ├── recipes/              ← user-authored SQL; tracked (existing)
      ├── index.db              ← was .codemap.db
      ├── index.db-shm          ← was .codemap.db-shm
      ├── index.db-wal          ← was .codemap.db-wal
      └── audit-cache/          ← was .codemap/audit-cache/ (existing)
  ```

  **Self-healing files (D11):** `<state-dir>/.gitignore` and `<state-dir>/config.json` are owned by idempotent `ensure*` reconcilers (`src/application/state-dir.ts`, `src/application/state-config.ts`) that run on every codemap boot — read → validate → reconcile → write only on drift. **The setup logic IS the migration**: future codemap versions add new generated artifacts to `STATE_GITIGNORE_BODY` (or extend the Zod schema), and every consumer's project repairs itself on the next `codemap` invocation. No more per-feature `.gitignore` patching in `agents-init.ts`.

  **Pre-v1 — no migration shim:**

  - `<root>/.codemap.db` → `<state-dir>/index.db` (rename basename)
  - `<root>/codemap.config.{ts,json}` → `<state-dir>/config.{ts,js,json}` (move file)
  - Existing dev clones: `rm .codemap.db .codemap.db-shm .codemap.db-wal` once and re-index; move `codemap.config.*` into `.codemap/` (or set `--config <old-path>` to keep using the legacy location explicitly).

  **New flags + env:**

  - `--state-dir <path>` — override the state directory (resolves relative to project root).
  - `CODEMAP_STATE_DIR` — same, env-var form.

  **Internal refactor:** new `src/cli/bootstrap-codemap.ts` extracts the `loadUserConfig + resolveCodemapConfig + initCodemap + configureResolver` dance from 9 cmd-\* files into one helper that also runs the self-healing reconcilers. Adding a new self-healing file is now a one-line addition there.

  Inspired by flowbite-react's `.flowbite-react/.gitignore` + `setup-*` pattern; expressed in codemap's own conventions (`ensure*` reconcilers, Zod schema as `z.infer` source of truth, pure `{before, after, written}` return shapes for testability).

  Plan: PR [#53](https://github.com/stainless-code/codemap/issues/53) (merged). Implementation: PR [#54](https://github.com/stainless-code/codemap/issues/54).

- [#50](https://github.com/stainless-code/codemap/pull/50) [`90092ae`](https://github.com/stainless-code/codemap/commit/90092ae51fc8d88e825cdd931bc3fb4bd9c9f047) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap impact <target>` — symbol/file blast-radius walker. Replaces hand-composed `WITH RECURSIVE` queries that agents struggle to write reliably with a single verb that walks the calls / dependencies / imports graphs (callers, callees, dependents, dependencies). Depth- and limit-bounded, cycle-detected.

  **Three transports, one engine:**

  - **CLI:** `codemap impact <target> [--direction up|down|both] [--depth N] [--via dependencies|calls|imports|all] [--limit N] [--summary] [--json]`
  - **MCP tool:** `impact` (registered alongside `show` / `snippet`)
  - **HTTP:** `POST /tool/impact`

  All three dispatch the same pure `findImpact` engine in `application/impact-engine.ts` per the post-PR [#41](https://github.com/stainless-code/codemap/issues/41) layering — adding tools never duplicates business logic.

  **Decisions worth knowing:**

  - **Target auto-resolution.** Contains `/` or matches `files.path` → file target; otherwise symbol (case-sensitive, exact). Symbol targets walk `calls`; file targets walk `dependencies` + `imports` (`resolved_path` only). Mismatched explicit `--via` choices land in `skipped_backends` (no error — agent sees why their selection yielded fewer rows than expected).
  - **Cycle detection.** SQLite has no native cycle predicate; we materialise a comma-bounded path string per row and `instr` it to break re-entry. Bounded depth + `--limit` (default 500) keep cyclic graphs cheap regardless. `--depth 0` walks unbounded but stays cycle-detected and limit-capped.
  - **Termination classification.** `summary.terminated_by`: `limit` > `depth` > `exhausted`. CI gates can branch on it.
  - **`--summary` shape.** Trims the `matches` array but preserves `summary.nodes` — the `jq '.summary.nodes'` consumption pattern still works.
  - **No SARIF / annotations.** Impact rows are graph traversals, not findings — wrong shape for those formats.

  **Engine sketch:** one `WITH RECURSIVE` query per (direction, backend) combo, JS-side merge + dedup by `(direction, kind, name?, file_path)` keeping the shallowest depth, then `summary.by_kind` + `terminated_by` classification.

  Plan: PR [#49](https://github.com/stainless-code/codemap/issues/49) (merged). Implementation: PR [#50](https://github.com/stainless-code/codemap/issues/50).

- [#44](https://github.com/stainless-code/codemap/pull/44) [`4ec51d8`](https://github.com/stainless-code/codemap/commit/4ec51d857955e2a055471decf70cfd953e36a056) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap serve` — HTTP server exposing the same tool taxonomy as `codemap mcp` over `POST /tool/{name}`. For non-MCP consumers (CI scripts, simple `curl`, IDE plugins that don't speak MCP).

  Default bind `127.0.0.1:7878` (loopback only — refuse `0.0.0.0` unless explicitly opted in via `--host 0.0.0.0`). Optional `--token <secret>` requires `Authorization: Bearer <secret>` on every request; `GET /health` is auth-exempt so liveness probes work without leaking the token. Bare `node:http` (no Express / Fastify dep) — runs on Bun + Node.

  **Routes:**

  - `POST /tool/{name}` — every MCP tool (query, query_recipe, query_batch, audit, context, validate, show, snippet, save_baseline, list_baselines, drop_baseline). Body `{<args>}`; response = same `codemap query --json` envelope (NOT MCP's `{content: [...]}` wrapper). `format: "sarif"` payloads ship as `application/sarif+json`; `format: "annotations"` as `text/plain`.
  - `GET /resources/{encoded-uri}` — mirror of MCP resources (`codemap://recipes`, `codemap://recipes/{id}`, `codemap://schema`, `codemap://skill`).
  - `GET /health` — liveness (auth-exempt); `GET /tools` / `GET /resources` — catalogs.
  - Errors: `{"error": "..."}` with HTTP status 400 / 401 / 404 / 500.
  - Every response carries `X-Codemap-Version: <semver>` so consumers can pin / detect upgrades.

  **Internals:** Tool bodies (`application/tool-handlers.ts`) and resource fetchers (`application/resource-handlers.ts`) are pure transport-agnostic — same handlers `codemap mcp` dispatches. No engine duplication; `mcp-server.ts` and `http-server.ts` both wrap the same `ToolResult` discriminated union.

  **Security:** CSRF + DNS-rebinding guard rejects requests with `Sec-Fetch-Site: cross-site` / `same-site` (modern-browser CSRF), any `Origin` header that isn't `null` (older-browser CSRF), and `Host` header mismatch on loopback bind (DNS rebinding) — runs on every request including auth-exempt `/health`. Defends against a malicious local webpage `fetch`-ing the API while the developer is browsing. Non-browser clients (curl, MCP hosts, CI scripts) don't send those headers and pass through. SIGINT / SIGTERM → graceful drain. 1 MiB request-body cap (DoS protection). SQLite reader concurrency handles parallel requests; `PRAGMA query_only = 1` set per connection.

- [#47](https://github.com/stainless-code/codemap/pull/47) [`5ef9ce4`](https://github.com/stainless-code/codemap/commit/5ef9ce4b398f60aa0e446dee5f8cc73e0978ae42) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap watch` — long-running process that re-indexes changed files in real time so every CLI / MCP / HTTP query reads live data without a per-query reindex prelude. Eliminates the single biggest source of agent-side friction: "is the index stale right now?"

  **Three shapes:**

  - **Standalone**: `codemap watch [--debounce 250] [--quiet]` — foreground process; logs `reindex N file(s) in Mms` per batch unless `--quiet`. SIGINT / SIGTERM drains pending edits.
  - **MCP killer combo**: `codemap mcp --watch [--debounce <ms>]` — boots stdio MCP server + watcher in one process. Long Cursor / Claude Code sessions never hit a stale index; agents stop having to remember to reindex between edit + query.
  - **HTTP killer combo**: `codemap serve --watch [--debounce <ms>]` — same shape for non-MCP consumers (CI scripts, IDE plugins, simple `curl`).

  **Audit prelude optimization:** when watch is active, `mcp audit`'s default incremental-index prelude becomes a no-op (the watcher already keeps the index fresh — saves the per-request reindex cost). Explicit `no_index: false` still forces the prelude.

  **Env shortcut:** `CODEMAP_WATCH=1` (or `"true"`) implies `--watch` for `mcp` / `serve` — useful for IDE / CI launches that can't easily edit the spawn command.

  **Backend:** [chokidar v5](https://github.com/paulmillr/chokidar) (selected via 6-watcher audit in PR [#46](https://github.com/stainless-code/codemap/issues/46)). Pure JS — runs identically on Bun + Node, no per-runtime branching, no native compile matrix on top of `bun:sqlite` / `better-sqlite3`. Cross-platform (macOS / Linux / Windows / WSL). Atomic-write + chunked-write detection out of the box. 1 dep (`readdirp`), 82 KB.

  **Filtering:** Only paths the indexer cares about trigger a reindex (TS / TSX / JS / JSX / CSS + project-local recipes under `<root>/.codemap/recipes/`). `node_modules` / `.git` / `dist` / configured `excludeDirNames` are skipped.

- [#57](https://github.com/stainless-code/codemap/pull/57) [`b5679a6`](https://github.com/stainless-code/codemap/commit/b5679a67de7b145c6b5937651d72f76bc6b1664c) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap ingest-coverage <path>` — static coverage ingestion. Reads Istanbul JSON (`coverage-final.json`) or LCOV (`lcov.info`) into a new `coverage` table joinable to `symbols`, so structural queries can compose coverage filters in pure SQL — no runtime tracer, no paid coverage stack.

  **Both formats land in v1** (Istanbul + LCOV) so every test runner is a first-class consumer on day one — `vitest --coverage`, `jest --coverage`, `c8`, `nyc` (Istanbul JSON), and `bun test --coverage` (LCOV) all work without waiting on a follow-up release.

  **Bundled recipes (auto-discovered, no opt-in needed):**

  - `untested-and-dead` — exported functions with no callers AND zero coverage; the killer recipe combining structural and runtime evidence axes.
  - `files-by-coverage` — files ranked ascending by statement coverage.
  - `worst-covered-exports` — top-20 worst-covered exported functions.

  Each recipe ships a frontmatter `actions` block so agents see per-row follow-up hints in `--json` output.

  **Schema:**

  - New `coverage` table with natural-key PK `(file_path, name, line_start)` — intentionally not a FK to `symbols.id` so coverage rows survive the `symbols` drop-recreate cycle on every `--full` reindex.
  - `idx_coverage_file_name` covers the typical join shape and the `GROUP BY file_path` scan used by the `files-by-coverage` recipe.
  - Three new `meta` keys (`coverage_last_ingested_at` / `_path` / `_format`) record ingest freshness.
  - `SCHEMA_VERSION` 5 → 6 — auto-rebuilds on next `codemap` run; the new table is empty until first `ingest-coverage` invocation. Subsequent bumps preserve coverage data via the `dropAll()` exclusion.

  **CLI:**

  ```bash
  codemap ingest-coverage coverage/coverage-final.json   # Istanbul (auto-detected)
  codemap ingest-coverage coverage/lcov.info             # LCOV (auto-detected)
  codemap ingest-coverage coverage --json                # directory probe (errors if both files present)

  codemap query --json --recipe untested-and-dead        # the killer query
  ```

  No `--source` flag — format is auto-detected from extension. No MCP / HTTP transport in v1 — coverage exposes as a SQL column, composable with every existing recipe and ad-hoc query through the existing `query` / `query_recipe` tools (no parallel surface).

  Plan: PR [#56](https://github.com/stainless-code/codemap/issues/56) (merged). Implementation: this PR.

- [#71](https://github.com/stainless-code/codemap/pull/71) [`fc6790b`](https://github.com/stainless-code/codemap/commit/fc6790ba5738fc284eaff1c8f11182ffd688c816) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(query): add `--format diff` and `--format diff-json`

  Adds transport-agnostic diff formatters for query row sets shaped as:

  ```sql
  SELECT
    'src/file.ts' AS file_path,
    42 AS line_start,
    'oldName' AS before_pattern,
    'newName' AS after_pattern
  ```

  - **`--format diff`** emits plain unified diff text, ready for `git apply --check`.
  - **`--format diff-json`** emits `{files, warnings, summary}` for agents that need structured hunks.
  - Source files are read at format time. If a file is missing or the indexed line no longer contains `before_pattern`, the formatter marks it `missing` / `stale` in `diff-json` and emits `# WARNING:` comments at the top of plain diff output.
  - Same formatter support is exposed through MCP / HTTP `format: "diff" | "diff-json"` on `query` and `query_recipe`.

  This is read-only preview infrastructure — codemap never writes files.

- [#74](https://github.com/stainless-code/codemap/pull/74) [`7889fed`](https://github.com/stainless-code/codemap/commit/7889fedfff865dc71accf35169a2d5a7b40681e2) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - GitHub Marketplace Action — Slices 1b-4 of [`docs/plans/github-marketplace-action.md`](../docs/plans/github-marketplace-action.md). v1.0 readiness; `action.yml` is now installable via `- uses: stainless-code/codemap@v1` once the corresponding tag is published.

  **`--ci` aggregate flag (Slice 1b)** on `query` + `audit`. Aliases `--format sarif` + `process.exitCode = 1` on findings/additions + suppresses no-locatable-rows stderr warning. Mutually exclusive with `--json` and `--format <other>`. Parser rejects contradictions with helpful errors.

  **`action.yml` + `scripts/detect-pm.mjs` (Slice 2).** Composite Action wrapping the codemap CLI. ~16 declarative inputs across 3 categories (where to run / what to run / what to do with output); Q1 resolution. Default α command on `pull_request` events: `audit --base ${{ github.base_ref }} --ci`; no-op on other events unless an explicit `command:` input is passed. Package-manager autodetection delegates to [`package-manager-detector`](https://github.com/antfu-collective/package-manager-detector) (antfu/userquin, MIT, 0 transitive deps); CLI invocation resolution via the library's `'execute-local'` / `'execute'` intents.

  **`codemap pr-comment` (Slice 3).** New CLI verb that renders a markdown PR-summary comment from a codemap-audit-JSON envelope or a SARIF doc. Auto-detects input shape; `--shape audit|sarif` overrides. Reads from a file or stdin (`-`). `--json` envelope emits `{ markdown, findings_count, kind }` for action.yml steps. Closes the SARIF→Code-Scanning gap for: private repos without GHAS, repos that haven't enabled Code Scanning, aggregate audit deltas without a single file:line anchor, trend / delta narratives, and bot-context seeding (review bots read PR conversation, not workflow artifacts). v1.0 ships the (b) summary-comment shape per Q4 resolution; (c) inline-review comments deferred to v1.x.

  **Dogfood (Slice 4).** New `action-smoke` job in `.github/workflows/ci.yml` runs `uses: ./` on every PR with `command: --version` to validate the composite-step flow + npm-pulled codemap binary. Non-blocking until v1.0.0 ships (at which point the smoke gates the build).

  **Engine + CLI separation discipline preserved:** `pr-comment-engine.ts` is pure; `cmd-pr-comment.ts` wraps it. Tests cover the engine (12 cases) and the CLI parser (4 audit + 4 query tests for `--ci`).

  **Lockstep agent updates** (per `docs/README.md` Rule 10): `.agents/rules/codemap.md` + `templates/agents/rules/codemap.md` gain rows for `--ci` and `pr-comment` so installed agents and this clone's session view stay in lockstep.

  Slice 5 (Marketplace publish + listing metadata) is post-merge — gated on a v1.0.0 tag.

- [`31479a5`](https://github.com/stainless-code/codemap/commit/31479a5154c1001f0a2371ff16287126cbe4c9bc) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(mcp/serve): default-ON watcher for `codemap mcp` and `codemap serve`

  Stale-index friction is empirically the most-frequent agent UX issue under `codemap mcp` (driving the watch-mode planning in PR [#46](https://github.com/stainless-code/codemap/issues/46)) and the most-frequent CI/IDE-plugin friction under `codemap serve`. Both modes are inherently long-running, so the chokidar co-process pays for itself immediately. Decision originally resolved 2026-05 (research note `§ 6 Q1`); this PR ships it.

  **New defaults.**

  - `codemap mcp` — watcher boots automatically; tools always read a live index.
  - `codemap serve` — same.
  - One-shot CLI defaults preserved: `codemap query` / `codemap show` / `codemap snippet` / etc. still spawn no watcher.

  **Opt out.**

  - `--no-watch` flag (new) — explicit opt-out for ephemeral-index workflows, fire-and-forget CI scripts, etc.
  - `CODEMAP_WATCH=0` / `CODEMAP_WATCH="false"` — env-shortcut mirroring `--no-watch` for IDE / CI launches that can't easily edit the spawn command.

  **Backwards-compat preserved.**

  - `--watch` flag still parses and is honored (no-op since it matches the new default; kept so existing scripts and launch commands don't break).
  - `CODEMAP_WATCH=1` / `CODEMAP_WATCH="true"` still parses (redundant after the flip, kept for backwards-compat).
  - `--no-watch` wins over `--watch` when both passed (last-write semantics).

  **Tradeoffs accepted.**

  - Slightly slower mcp/serve startup (~chokidar boot cost, validated tiny on Bun + Node by PR [#46](https://github.com/stainless-code/codemap/issues/46)'s 6-watcher audit).
  - Spawns a second process — visible to users running `htop` / `Activity Monitor`. Worth it for the live-index correctness gain.

  **Tests:** 12 new tests across `cmd-mcp.test.ts` and `cmd-serve.test.ts` cover default-ON behavior, `--no-watch` opt-out, env opt-out (`CODEMAP_WATCH=0` / `"false"`), env opt-in still honored (`CODEMAP_WATCH=1`), and `--no-watch` wins over `--watch`.

  **Lockstep updates:** `templates/agents/rules/codemap.md`, `templates/agents/skills/codemap/SKILL.md`, `.agents/rules/codemap.md`, `.agents/skills/codemap/SKILL.md`, and `README.md` all updated to reflect the new defaults + opt-out shape per `docs/README.md` Rule 10.

- [#71](https://github.com/stainless-code/codemap/pull/71) [`fc6790b`](https://github.com/stainless-code/codemap/commit/fc6790ba5738fc284eaff1c8f11182ffd688c816) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(recipes): parametrised recipe support + `find-symbol-by-kind`

  Recipes may now declare `params` in sibling `<id>.md` frontmatter and consume values through positional `?` placeholders in SQL. Values validate before SQL binding and support `string`, `number`, and `boolean` types.

  **CLI**

  - `codemap query --recipe <id> --params key=value[,key=value]`
  - `--params` may be repeated; duplicate keys use last-write semantics.
  - Values may contain `=` (split on first equals). Values containing literal commas should use repeated `--params`.
  - Param validation is strict: missing required, unknown, and malformed values return `{error}`.

  **MCP / HTTP**

  - `query_recipe` accepts `params: {key: value}`.
  - HTTP `POST /tool/query_recipe` uses the same shape.

  **Catalog**

  - `--recipes-json`, `codemap://recipes`, and `codemap://recipes/{id}` expose the `params` declaration for each parametrised recipe.

  **Example bundled recipe**

  - `find-symbol-by-kind` demonstrates the new path:
    `codemap query --json --recipe find-symbol-by-kind --params kind=function,name_pattern=%Query%`

  No schema bump. Runtime remains read-only via `PRAGMA query_only=1`; params are bound through SQLite placeholders, not string interpolation.

- [#30](https://github.com/stainless-code/codemap/pull/30) [`a309d52`](https://github.com/stainless-code/codemap/commit/a309d52d2527084348578d6c1278d7a7fc245108) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap query --save-baseline` / `--baseline` — snapshot a query result set and diff against it later. Stored in the new `query_baselines` table inside `.codemap.db` (no parallel JSON files). `--baselines` lists saved snapshots, `--drop-baseline <name>` deletes one. Diff identity is per-row `JSON.stringify` equality; `--summary` collapses to `{added: N, removed: N}`. Recipe `actions` attach to the `added` rows when running under `--baseline`. Baselines survive `--full` and SCHEMA rebuilds. `SCHEMA_VERSION` bumps from 4 to 5.

- [#37](https://github.com/stainless-code/codemap/pull/37) [`5110b1a`](https://github.com/stainless-code/codemap/commit/5110b1a595bb4b971710d0367d56770c82c91651) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(recipes): recipes-as-content registry — bundled .md siblings + project-local recipes

  Two complementary capabilities:

  1. **Bundled recipes get richer descriptions.** Every bundled recipe in
     `templates/recipes/` is now a `<id>.sql` file paired with an optional
     `<id>.md` description body (replaces the inline TypeScript map in
     `src/cli/query-recipes.ts`). Per-row `actions` templates live in YAML
     frontmatter on the `.md` instead of code. Same surface for end users
     (`--recipe <id>` / `--recipes-json` / `codemap://recipes`); single
     storage shape across bundled + project recipes.

  2. **Project-local recipes** — drop `<id>.{sql,md}` files into
     `<projectRoot>/.codemap/recipes/` to ship team-internal SQL as first-
     class recipes. Auto-discovered via `--recipe <id>`, surfaced in
     `--recipes-json` and the `codemap://recipes` MCP resource alongside
     bundled. Project recipes win on id collision; the catalog entry
     carries `shadows: true` on overrides so agents reading the catalog
     at session start see when a recipe behaves differently from the
     documented bundled version (per-execution response shape stays
     unchanged — uniformity contract preserved).

  Catalog entries (`--recipes-json` output, `codemap://recipes`
  payload) gain three additive fields: `body` (full Markdown body),
  `source` (`"bundled" | "project"`), and `shadows?` (true on
  project entries that override a bundled id). Existing consumers
  that destructure `{id, description, sql, actions?}` keep working.

  Validation: load-time lexical scan rejects DML / DDL keywords
  (`INSERT` / `UPDATE` / `DELETE` / `DROP` / `CREATE` / `ALTER` /
  `ATTACH` / `DETACH` / `REPLACE` / `TRUNCATE` / `VACUUM` / `PRAGMA`)
  in recipe SQL with recipe-aware error messages — defence in depth
  alongside the runtime `PRAGMA query_only=1` backstop in
  `query-engine.ts` shipped in the previous release.

  Implementation: pure transport-agnostic loader in
  `src/application/recipes-loader.ts`; thin shim in
  `src/cli/query-recipes.ts` preserves backwards-compat exports
  (`QUERY_RECIPES`, `getQueryRecipeSql`, etc.). Hand-rolled YAML
  frontmatter parser scoped to the `actions` shape (no `js-yaml`
  dependency).

  `.codemap.db` is gitignored as before; `.codemap/recipes/` is NOT
  (verified via `git check-ignore`) — recipes are git-tracked source
  code authored for human review.

- [#71](https://github.com/stainless-code/codemap/pull/71) [`fc6790b`](https://github.com/stainless-code/codemap/commit/fc6790ba5738fc284eaff1c8f11182ffd688c816) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(recipes): add read-only `rename-preview` recipe

  Adds a conservative `rename-preview` bundled recipe that composes the new parametrised recipe infrastructure with the new diff formatters:

  ```bash
  codemap query --recipe rename-preview \
    --params old=usePermissions,new=useAccess,kind=function \
    --format diff
  ```

  The v1 recipe emits rows shaped for `--format diff` / `diff-json` and covers:

  - symbol definition lines from `symbols`
  - direct named import specifier lines from `imports.specifiers` when `imports.resolved_path` points at the target symbol file

  It intentionally does **not** cover call sites, re-export alias chains, string literals, comments, dynamic dispatch, or template-literal property access yet. Those require more precise source-location substrate (for calls / exports) or non-structural search. The recipe `.md` documents the caveats clearly and repeats the key product-floor rule: codemap never writes files; this is a preview for review / `git apply --check`.

  Parameters:

  - `old` (required string)
  - `new` (required string)
  - `kind` (optional string)
  - `in_file` (optional string path prefix)
  - `include_tests` (optional boolean, default true)
  - `include_re_exports` (optional boolean, default true; reserved until export locations are indexed)

- [#43](https://github.com/stainless-code/codemap/pull/43) [`4061ac3`](https://github.com/stainless-code/codemap/commit/4061ac36ee1b4ae7b5cba94188adc824c5b5d8bd) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap query --format <text|json|sarif|annotations>` — pipe any recipe row-set into GitHub Code Scanning (SARIF 2.1.0) or surface findings inline on PRs (GH Actions `::notice file=…,line=…::msg`). Pure output-formatter additions on top of the existing JSON pipeline; no schema impact.

  Auto-detects file-path columns (`file_path` / `path` / `to_path` / `from_path` priority) and `line_start` (+ optional `line_end`) for SARIF region. Aggregate recipes without locations (`index-summary`, `markers-by-kind`) emit `results: []` + a stderr warning. Rule id is `codemap.<recipe-id>` for `--recipe`, `codemap.adhoc` for ad-hoc SQL. Default `result.level` is `"note"`; per-recipe overrides via `<id>.md` frontmatter (`sarifLevel`, `sarifMessage`, `sarifRuleId`) deferred to v1.x.

  `--format` overrides `--json` when both passed; `--json` stays as the alias for `--format json`. Incompatible with `--summary` / `--group-by` / baseline (different output shapes — sarif/annotations only support flat row lists).

  MCP `query` and `query_recipe` tools accept the same `format: "sarif" | "annotations"` argument; `query_batch` deferred to v1.x.

- [#75](https://github.com/stainless-code/codemap/pull/75) [`ba01d81`](https://github.com/stainless-code/codemap/commit/ba01d81303820a374ad96b157ce14dfd0378e4b1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `suppressions` substrate — opt-in recipe-suppression markers parsed from source comments. The markers parser now recognises `// codemap-ignore-next-line <recipe-id>` and `// codemap-ignore-file <recipe-id>` (also `#`, `--`, `<!--`, `/*` leaders for non-JS files) and writes them to a new `suppressions(file_path, line_number, recipe_id)` table. Two scopes encoded by `line_number`: positive = next-line (the directive sits one line above; `line_number` points at the suppressed line), `0` = file scope.

  Recipe authors opt in via `LEFT JOIN suppressions s ON s.file_path = … AND s.recipe_id = '<id>' AND (s.line_number = 0 OR s.line_number = <row's line>) WHERE s.id IS NULL`. Ad-hoc SQL is unaffected. Bundled recipes that opt in today: `untested-and-dead` (line + file) and `unimported-exports` (file only — `exports` has no `line_number` column, so per-line suppression isn't expressible there).

  **Stays consistent with the "no opinionated rule engine" Floor** — no severity, no suppression-by-default, no universal-honor model. The suppression is consumer-chosen substrate: recipe authors choose whether to honor it; consumers can override per recipe by writing project-local SQL that ignores suppressions or filters differently. The leader regex requires the directive to start a line (modulo whitespace) so directives never match inside string literals — both this clone's tests and recipe `.md` examples use the directive text in prose without polluting the index.

  Schema bumps to **10** — `--full` rebuild auto-runs on next index pass. `dropAll()` includes `suppressions` (index-data table, not user data). Surfaced in agent rules + skills + glossary + architecture schema docs per Rule 10.

- [#39](https://github.com/stainless-code/codemap/pull/39) [`7460b46`](https://github.com/stainless-code/codemap/commit/7460b4652181a5bfec5b826b523d143699d7b8d0) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(show + snippet): targeted-read CLI verbs + MCP tools

  Two sibling verbs that close the "agent wants to read this thing" loop
  without composing SQL:

  - **`codemap show <name>`** — returns metadata
    (`file_path:line_start-line_end` + `signature` + `kind`) for the
    symbol(s) matching the exact name (case-sensitive).
  - **`codemap snippet <name>`** — same lookup; each match also carries
    `source` (file lines from disk), `stale` (true when content_hash
    drifted since indexing), `missing` (true when file is gone).

  Both share the same flag set (`--kind <k>` filter, `--in <path>` file
  scope — directory prefix or exact file, normalized via the existing
  `toProjectRelative` helper for cross-platform consistency).

  Output is the agent-friendly `{matches, disambiguation?}` envelope on
  both CLI `--json` and MCP responses (uniformity contract per the MCP
  plan). Single match → `{matches: [{...}]}`; multi-match adds
  `disambiguation: {n, by_kind, files, hint}` — structured aids so the
  agent narrows without scanning every row. Forward-extensible (future
  `nearest_to_cursor` / `most_recently_modified` / `caller_count` fields
  land as additive keys).

  MCP tools `show` and `snippet` register parallel to the CLI verbs and
  auto-inherit the same envelope shape.

  Stale-file behavior on snippet: `source` is always returned when the
  file exists; `stale: true` is metadata the agent reads. No refusal,
  no auto-reindex side-effects — read tool stays read-only.

  Architecturally: pure transport-agnostic engine in
  `src/application/show-engine.ts` (mirrors the cmd-_ ↔ _-engine seam
  from PRs [#33](https://github.com/stainless-code/codemap/issues/33) / [#35](https://github.com/stainless-code/codemap/issues/35) / [#37](https://github.com/stainless-code/codemap/issues/37)); thin CLI verbs in `src/cli/cmd-show.ts`

  - `src/cli/cmd-snippet.ts`. Reuses `findSymbolsByName`, `hashContent`
    (from `src/hash.ts`), `toProjectRelative` (now exported from
    `cmd-validate.ts`), and `files.content_hash` — same primitives the
    existing `validate` command already uses for stale detection. No
    schema change.

  Test coverage: 19 engine tests (lookup variants, line slicing, stale
  detection, missing files), 13 cmd-show parser/envelope tests, 11
  cmd-snippet parser/envelope/stale tests, 8 in-process MCP integration
  tests via `@modelcontextprotocol/sdk`'s `InMemoryTransport`.

- [#75](https://github.com/stainless-code/codemap/pull/75) [`ba01d81`](https://github.com/stainless-code/codemap/commit/ba01d81303820a374ad96b157ce14dfd0378e4b1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap ingest-coverage --runtime <dir>` — V8 runtime coverage parser. Reads a `NODE_V8_COVERAGE=...`-style directory (one or more `coverage-<pid>-<ts>-<seq>.json` files) and dispatches to the existing `upsertCoverageRows` core through a new `ingestV8` parser. Each script's byte-offset ranges are converted to per-line hit counts via innermost-wins range walking (smaller, more specific ranges override the function-as-a-whole count — matches V8's documented semantics). Skips non-`file://` URLs (Node internals, `evalmachine.<anonymous>`); merges duplicate-URL scripts across dumps so multi-process test runs don't inflate `total_statements`.

  Format auto-detection is unchanged for files (`.json` → istanbul, `.info` → lcov, directory of either → probe both with explicit-error on ambiguity); `--runtime` is the explicit opt-in for V8 directories. The `coverage` table schema doesn't move — V8 rows write through the same `(file_path, name, line_start, hit_statements, total_statements, coverage_pct)` projection, so every existing JOIN (`untested-and-dead`, `files-by-coverage`, `worst-covered-exports`) works unchanged.

  Useful for "delete cold code with stronger evidence" agent flows: production-style traces from real test runs feed the same recipes that consume Istanbul/LCOV today. **Local-only — SaaS aggregation explicitly out of scope** (different product class). The parser stays in-process; no aggregation server, no upload primitive. New `format: "v8"` arm on the result envelope; existing `"istanbul" | "lcov"` consumers don't break.

  Engine module: `application/coverage-engine.ts` (added `ingestV8`, `V8ScriptCoverage`, `V8FunctionCoverage`, `V8CoveragePayload` exports). CLI module: `cli/cmd-ingest-coverage.ts` (added `--runtime` flag, `resolveV8Directory` helper that reads every top-level `*.json` in the directory and merges their `result` arrays). Pure additive — `--json` output gains `"format": "v8"` as a possible value.

### Patch Changes

- [#33](https://github.com/stainless-code/codemap/pull/33) [`114303f`](https://github.com/stainless-code/codemap/commit/114303fcbc9f61a033174c1ffaa94e3bc4003014) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap audit` (B.5 v1) — structural-drift command emitting `{head, deltas}` where each `deltas[<key>]` carries `{base, added, removed}`. Three v1 deltas: `files`, `dependencies`, `deprecated`. Two snapshot-source shapes — `--baseline <prefix>` (auto-resolves `<prefix>-files` / `<prefix>-dependencies` / `<prefix>-deprecated` in `query_baselines`) and `--<delta>-baseline <name>` (explicit per-delta override; composes with `--baseline`). Reuses B.6 baselines; no schema bump. `--summary` collapses to per-delta counts; `--no-index` skips the auto-incremental-index prelude. v1 ships no `verdict` / threshold config — consumers compose `--json` + `jq` for CI exit codes (v1.x slice). `--base <ref>` (worktree+reindex snapshot) defers to v1.x.

- [#70](https://github.com/stainless-code/codemap/pull/70) [`db2f27a`](https://github.com/stainless-code/codemap/commit/db2f27a69747b73c244d19583d1e54476b9a8bc8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(complexity): cyclomatic complexity column on `symbols` + bundled recipe (research note § 1.4 ship-pick (c))

  Adds per-function cyclomatic complexity computed during AST walking. Schema bump `SCHEMA_VERSION` 7 → 8 — first reindex after upgrade triggers a full rebuild via the existing version-mismatch path.

  **What lands:**

  - New `complexity REAL` column on `symbols`. Computed via McCabe formula (`1 + decision points`) for function-shaped symbols (top-level `function` declarations + arrow-function consts). `NULL` for non-functions (interfaces, types, enums, plain consts) and class methods (v1 limitation; documented in the recipe `.md`).
  - Decision points counted: `if`, `while`, `do…while`, `for`, `for…in`, `for…of`, `case X:` arms (not `default:` fall-through), `&&` / `||` / `??` short-circuit operators, `?:` ternary, `catch` clauses.
  - New bundled recipe `high-complexity-untested` — function-shaped symbols with complexity ≥ 10 AND measured coverage < 50%. Combines structural + runtime evidence axes; surfaces refactor-priority candidates that single-axis recipes (`untested-and-dead`, `worst-covered-exports`) miss because they're "called but undertested."

  **Implementation:**

  - Parser visitor (`src/parser.ts`) maintains a `complexityStack` keyed by symbol index. On function entry, pushes counter at 1 + symbol index. Branching-node visitors increment the top counter. On function exit, pops and writes complexity into the symbol row already pushed during entry.
  - Nested function declarations get their own stack entries — inner branches don't count toward the outer function. (Standard McCabe — each function counted independently.)

  **Pre-v1 patch** per `.agents/lessons.md` "changesets bump policy": schema-bumping changes are minor in semver but pre-v1 we default to patch unless the bump forces a `.codemap.db` rebuild. This one does (column added; auto-detected by `createSchema()` mismatch path) — every consumer's first run after upgrade re-indexes from scratch.

  Agent rule + skill lockstep updated per `docs/README.md` Rule 10 — both `templates/agents/` and `.agents/` codemap rule + skill mention the `complexity` column, the new recipe, and the cyclomatic-complexity definition.

  **Out of scope:**

  - **Class method complexity** — `MethodDefinition` visitor currently doesn't push to the complexity stack. Documented in `high-complexity-untested.md` v1 limitation; refactor opportunity for class-heavy projects.
  - **Per-class / per-file rollups** — `complexity` is per-symbol; project-local recipes can `SUM` / `AVG` it as needed.

- [#69](https://github.com/stainless-code/codemap/pull/69) [`560390b`](https://github.com/stainless-code/codemap/commit/560390b0b8dc13bc8c6ba70f0b230e73619696d6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(fts5+mermaid): opt-in FTS5 virtual table + Mermaid output formatter

  Implements the FTS5+Mermaid plan ([`docs/plans/fts5-mermaid.md`](https://github.com/stainless-code/codemap/blob/main/docs/plans/fts5-mermaid.md)) — two non-goal flips in one PR.

  **FTS5 (opt-in, default OFF):**

  - New `source_fts` virtual table — `(file_path UNINDEXED, content)` columns, `tokenize='porter unicode61'`. Always created; populated only when toggle is on.
  - Toggle via `codemap.config.ts` `fts5: true` OR `--with-fts` CLI flag at index time. CLI overrides config (logs stderr line on override).
  - Indexer tees file content into `source_fts` in same transaction as `files` row insert (atomic). Worker → main serialization cost is zero on default-OFF path.
  - Toggle-change auto-detect via `meta.fts5_enabled` — flipping `fts5: false → true` auto-upgrades incremental → full rebuild so `source_fts` is consistently populated.
  - DB-size telemetry on first FTS5 populate: `[fts5] source_fts populated: <N> files / <X> KB`.
  - Bundled demo recipe `text-in-deprecated-functions` — `@deprecated` functions in files containing `TODO`/`FIXME`/`HACK` markers AND coverage `<50%`. Demonstrates FTS5 ⨯ `symbols` ⨯ `coverage` JOIN composability that ripgrep can't match.

  **Mermaid output formatter:**

  - New `--format mermaid` output mode. Renders `{from, to, label?, kind?}` row-shape as `flowchart LR`.
  - **Bounded-input contract** (50-edge ceiling, `MERMAID_MAX_EDGES`): unbounded inputs reject with a scope-suggestion error naming the recipe + count + scoping knobs (`LIMIT` / `--via` / `WHERE`). Auto-truncation deliberately out of scope (would be a verdict masquerading as an output mode).
  - Available across CLI, MCP `query` / `query_recipe` tools, HTTP `POST /tool/query` (text/plain content type).

  Schema bump: `SCHEMA_VERSION` 6 → 7. First reindex after upgrade triggers a full rebuild via the existing version-mismatch path; existing `.codemap/index.db` is preserved (only schema-managed tables get dropped + recreated).

  **Pre-v1 patch** per `.agents/lessons.md` "changesets bump policy" — additive feature, default-OFF for FTS5, behaviour-preserving for existing users (`--with-fts` is opt-in; Mermaid is a new output mode).

  Agent rule + skill lockstep updated per `docs/README.md` Rule 10 — both `templates/agents/` and `.agents/` mention `--with-fts`, `--format mermaid`, the new bundled recipe, and the bounded-input contract.

- [#41](https://github.com/stainless-code/codemap/pull/41) [`0134944`](https://github.com/stainless-code/codemap/commit/0134944c2df9bbed00e4d40ce6ac3c135a983eb8) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Internal refactor — lift `cli/*` envelope builders + path helpers into `application/*` engines so `application/mcp-server.ts` no longer reaches sideways into `cli/`. Affected modules: `audit-engine` (added `resolveAuditBaselines`), new `context-engine` (`buildContextEnvelope`, `classifyIntent`, `ContextEnvelope`), new `validate-engine` (`computeValidateRows`, `toProjectRelative`), `show-engine` (added `buildShowResult`, `buildSnippetResult`, `ShowResult`, `SnippetResult`, `SnippetMatch`), `query-recipes` moved from `cli/` to `application/`. CLI verbs stay shells (parse / help / run / render). No behavior change, no public API change — `cli/cmd-*` and `application/*` are internal modules; the published surface (`api.ts`, the `codemap` binary, the MCP server) is untouched.

- [#67](https://github.com/stainless-code/codemap/pull/67) [`3e03db7`](https://github.com/stainless-code/codemap/commit/3e03db7a62584b4e676261dbdbfc7fb497c2c50a) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(mcp): add `codemap://files/{path}` + `codemap://symbols/{name}` resources (research note § 1.8)

  Two new MCP / HTTP resources for direct agent reads — saves the recipe-compose round-trip when the agent just wants "everything about this file" or "where is this symbol?".

  - **`codemap://files/{path}`** — per-file roll-up. Returns `{path, language, line_count, symbols, imports, exports, coverage}`. `imports.specifiers` parsed inline (callers don't have to JSON.parse). `coverage` is `{measured_symbols, avg_coverage_pct, per_symbol}` when coverage was ingested, else `null`. URI-encode the path.
  - **`codemap://symbols/{name}`** — symbol lookup by exact name. Returns `{matches, disambiguation?}` envelope (same shape as the `show` verb per PR [#39](https://github.com/stainless-code/codemap/issues/39)). Optional `?in=<path-prefix>` query parameter mirrors `show --in <path>` (directory prefix or exact file).

  Both reuse existing infrastructure (no schema bump): `codemap://files/` queries the existing tables; `codemap://symbols/` reuses `findSymbolsByName` + `buildShowResult` from `application/show-engine.ts`.

  **Caching policy:** catalog-style resources (`recipes`, `schema`, `skill`) lazy-cache as before. Data-shaped resources (`files/`, `symbols/`) read live every call — no caching, since the index can change between requests under `--watch`.

  Both available over MCP `read_resource` and HTTP `GET /resources/{encoded-uri}` via the existing dispatcher (no new transport plumbing).

  Agent rule + skill lockstep updated per `docs/README.md` Rule 10 — both `templates/agents/` and `.agents/` codemap rule + skill mention the new resource templates + caching policy.

- [`8da7f3d`](https://github.com/stainless-code/codemap/commit/8da7f3df36460ae366f1ad5d0a22cea1e66d0559) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - docs(cli): `mcp --help` and `serve --help` now list every shipped tool + resource

  Stale help text in `src/cli/cmd-mcp.ts` and `src/cli/cmd-serve.ts` listed the original v1 tool / resource taxonomy. Updated to match what's registered today (verified against `src/application/mcp-server.ts`):

  - **`mcp --help` Tools section** now includes `show`, `snippet`, `impact` (was missing all three).
  - **`mcp --help` Resources section** now distinguishes lazy-cached catalog resources (`recipes`, `recipes/{id}`, `schema`, `skill`) from live read-per-call resources (`files/{path}`, `symbols/{name}`) — was listing only the original four.
  - **`serve --help` Routes section** now includes `POST /tool/impact` (was missing) and lists every mirrored MCP resource explicitly under `GET /resources/{encoded-uri}` (was a `...` ellipsis).

  No behavior change — purely a documentation accuracy fix. Bundled agent rule + skill (`templates/agents/` and `.agents/`) already enumerate the six resources correctly.

- [#75](https://github.com/stainless-code/codemap/pull/75) [`ba01d81`](https://github.com/stainless-code/codemap/commit/ba01d81303820a374ad96b157ce14dfd0378e4b1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Outcome-shaped CLI aliases — five thin top-level verbs that wrap `query --recipe <id>`:

  - `codemap dead-code` → `query --recipe untested-and-dead`
  - `codemap deprecated` → `query --recipe deprecated-symbols`
  - `codemap boundaries` → `query --recipe boundary-violations`
  - `codemap hotspots` → `query --recipe fan-in`
  - `codemap coverage-gaps` → `query --recipe worst-covered-exports`

  Every `query` flag passes through (`--json`, `--format sarif|annotations|mermaid|diff|diff-json`, `--ci`, `--summary`, `--changed-since <ref>`, `--group-by owner|directory|package`, `--params key=value`, `--save-baseline`, `--baseline`). Run `codemap <alias> --help` for the wrapped recipe id.

  Closes the verb-obviousness gap — `codemap dead-code` is more discoverable than `codemap query --recipe untested-and-dead`. Capped at five to avoid alias-sprawl per [`roadmap.md`](../docs/roadmap.md); promote a sixth only when the recipe becomes a headline outcome.

  Mapping lives in `src/cli/aliases.ts` (`OUTCOME_ALIASES`); rewrite happens before dispatch in `src/cli/main.ts`. Pure CLI surface; no schema, no engine, no new substrate. Moat-A clean — the alias is a one-line `query --recipe <id>` rewrite, not a new primitive; the recipe IS the SQL.

- [#76](https://github.com/stainless-code/codemap/pull/76) [`dfbf4e1`](https://github.com/stainless-code/codemap/commit/dfbf4e1458542a8f0d55211bda7533e14d8cde0d) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Recipe-recency tracking** — every successful `--recipe` call now writes to a new `recipe_recency(recipe_id PK, last_run_at, run_count)` table. `--recipes-json` and the matching `codemap://recipes` / `codemap://recipes/{id}` MCP resources gain inline `last_run_at: number | null` + `run_count: number` fields per entry, so agent hosts can rank live recipes ahead of historic ones via `jq 'sort_by(.last_run_at // 0) | reverse'`. Default ON; opt-out via `.codemap/config` `recipeRecency: false` (short-circuits before any DB write — no rows ever land).

  Two write sites both call `tryRecordRecipeRun` (the failure-isolated wrapper around `recordRecipeRun`) from `application/recipe-recency.ts`: `handleQueryRecipe` in `application/tool-handlers.ts` (covers MCP + HTTP — both flow through it) and `runQueryCmd` in `cli/cmd-query.ts` (CLI — `finally` block keys off a local `recipeQuerySucceeded` flag, NOT `process.exitCode`, so `--ci`'s deliberate exit-1-on-findings is recognised as success). Counts only successful runs; recency-write failures are swallowed with a stderr `[recency] write failed: <reason>` warning so they NEVER block the recipe response. The 90-day rolling window is enforced eagerly on the write path (single indexed `DELETE` inside `recordRecipeRun` before the upsert); reads filter at SELECT time (`WHERE last_run_at >= cutoff`) and never mutate the DB so the catalog stays side-effect free for `--recipes-json` and the MCP `codemap://recipes` resources.

  The MCP/HTTP catalog cache was dropped — caching the JSON.stringify result alongside recency would freeze `last_run_at` at first-read forever per long-running `codemap mcp` / `codemap serve` lifetime. The underlying `listQueryRecipeCatalog()` is itself module-cached upstream, so the extra cost is one DB-read + one JSON.stringify per call. Schema / skill resources stay cached.

  **Local-only — no upload primitive ever ships.** The Floor exists to resist accumulation pressure. Sibling to `query_baselines` / `coverage`: intentionally absent from `dropAll()` so `--full` and `SCHEMA_VERSION` rebuilds preserve user-activity history. **No `SCHEMA_VERSION` bump** — the new table is purely additive and lands on existing DBs via `CREATE TABLE IF NOT EXISTS` on next boot.

  Schema docs: `architecture.md` § `recipe_recency`. Term entry: `glossary.md`. Bundled agent rule + skill (`templates/agents/`) + dev-side mirror (`.agents/`) updated in lockstep per Rule 10.

- [#65](https://github.com/stainless-code/codemap/pull/65) [`1b7a5c7`](https://github.com/stainless-code/codemap/commit/1b7a5c73fbabfc1cb5827e9090e32728d9d469bf) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(recipes): ship two new bundled recipes from research note § 1

  - **`components-touching-deprecated`** (research note § 1.1) — UNION of two paths surfacing components that touch `@deprecated` symbols: hook path (`components.hooks_used` JSON overlap) + call path (`calls.caller_name = component`, `callee_name` is `@deprecated`). Hook-only variants ship false negatives — recipe spells out the explicit UNION. Action template `review-deprecation-impact`.
  - **`refactor-risk-ranking`** (research note § 1.4) — per-file ranking by `(fan_in + 1) × (100 - avg_coverage_pct)`. Three correctness fixes vs the naïve formula: orphans (`fan_in = 0`) score on coverage alone via `+1`; NULL `coverage_pct` treated as 0% via `COALESCE` (otherwise the row drops from `ORDER BY`); files with no exports excluded (no public-API surface to refactor externally). Output is per-file (not per-symbol) — empirical test showed per-symbol ranking ties on file-level fan_in. Per-symbol via `calls` is a documented tuning axis for project-local override. Action template `review-refactor-impact`.

  Both recipes use only existing substrate (`components`, `calls`, `symbols`, `dependencies`, `coverage`, `files`) — no schema bump. Bundled recipe content follows the existing recipe-as-content registry pattern (PR [#37](https://github.com/stainless-code/codemap/issues/37)); project-local overrides live at `<projectRoot>/.codemap/recipes/<id>.{sql,md}`.

  Agent rule + skill lockstep updated per `docs/README.md` Rule 10 — both `templates/agents/` (ships to npm via `codemap agents init`) and `.agents/` (this clone's mirror) gain trigger-pattern entries, quick-reference rows, and recipe-id list updates.

- [#66](https://github.com/stainless-code/codemap/pull/66) [`f121d84`](https://github.com/stainless-code/codemap/commit/f121d845cd2108608c5829c44144fee5b1095bac) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - feat(recipes): ship `unimported-exports` recipe (research note § 1.2)

  Surfaces exports that have no detectable import. Useful as a starting candidate list for "what's unused?" — explicitly **NOT** a "safe to delete" list.

  V1 limitations documented in the recipe `.md`:

  1. **Re-export chains not followed** — false positives if A re-exports `bar` from B and consumers import `bar` from A. Tracked under research note § 1.2; future recipe with recursive CTE walking `re_export_source` will close the gap.
  2. **Unresolved imports ignored** — when `imports.resolved_path IS NULL` (codemap's resolver couldn't resolve a `tsconfig.json` path alias or external package), those rows don't count toward "used" matching.
  3. **Default exports skipped** — common framework entry points (Next.js `page.tsx`, Storybook stories, `vite.config.ts`) skipped to reduce noise. Override in project-local recipe if you want to include them.

  Action template `review-for-deletion` (auto_fixable: false) — agents flag for manual verification before deletion.

  Agent rule + skill lockstep updated per `docs/README.md` Rule 10 — both `templates/agents/` and `.agents/` codemap rule + skill gain trigger-pattern row, quick-reference row, and recipe-id list update.

- [#75](https://github.com/stainless-code/codemap/pull/75) [`ba01d81`](https://github.com/stainless-code/codemap/commit/ba01d81303820a374ad96b157ce14dfd0378e4b1) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `unused-type-members` recipe — field-level enumeration of `type_members` whose owning type has no detectable importer in the project. Sister recipe to `unimported-exports`: same upstream signal at the type level, but JOINed against `type_members` so each row carries the field's name, type annotation, optionality, and readonly flag. Useful when planning a deletion of an interface and you need the full field inventory before drafting the codemod.

  **Strictly advisory.** Codemap doesn't track property access, so the recipe inherits all of `unimported-exports`'s false-positive classes plus the per-field opaqueness of indexed access (`T['field']`), `keyof T`, mapped types, type spreads, destructuring, and re-export chains. Output is a STARTING POINT for human review, never a "safe to delete" list. Bundled `.md` documents every caveat and includes tuning axes for project-local overrides.

  `unused-type-members` joins the standard recipe taxonomy and ships in `templates/recipes/unused-type-members.{sql,md}`. Reachable as `codemap query --recipe unused-type-members` (or via the `--format sarif` / `--format annotations` / `--ci` aggregate flags); rule id is `codemap.unused-type-members`. Golden-query expectation lives at `fixtures/golden/minimal/unused-type-members.json`. Pure recipe addition — no schema impact, no engine change.

## 0.4.0

### Minor Changes

- [#28](https://github.com/stainless-code/codemap/pull/28) [`91598bc`](https://github.com/stainless-code/codemap/commit/91598bc90889d092fae04e9b51b637e61f6058e4) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `symbols.visibility` column — JSDoc visibility tag (`@public` / `@private` / `@internal` / `@alpha` / `@beta`) extracted at parse time and stored as a real column. Replaces the `LIKE '%@beta%'` regex in the `visibility-tags` recipe. `SCHEMA_VERSION` bumps from 3 to 4 — `.codemap.db` rebuilds automatically on next index. Helper `extractVisibility(doc)` exported from `parser.ts`. New partial index `idx_symbols_visibility` covers `WHERE visibility IS NOT NULL` queries.

### Patch Changes

- [#29](https://github.com/stainless-code/codemap/pull/29) [`03fbddf`](https://github.com/stainless-code/codemap/commit/03fbddfc06f0eb3d7d390d3288ee290d9c4285be) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Update bundled `templates/agents/` rule and skill to cover the recent CLI surface — `codemap query --summary` / `--changed-since <ref>` / `--group-by owner|directory|package`, per-row recipe `actions`, and the new `symbols.visibility` column. The dev-side `.agents/` mirror is updated in lockstep so this clone stays self-consistent.

- [#26](https://github.com/stainless-code/codemap/pull/26) [`c32f052`](https://github.com/stainless-code/codemap/commit/c32f0522321040358dcd0f2d89946dfbb533b9ca) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - `codemap query` Tier A flags — `--summary`, `--changed-since <ref>`, `--group-by owner|directory|package`, plus per-row `actions` templates on bundled recipes. All output filters; the SQL still executes against the index. Ad-hoc SQL and the `cm.query()` programmatic API stay unchanged.

## 0.3.0

### Minor Changes

- [#23](https://github.com/stainless-code/codemap/pull/23) [`ebd4c34`](https://github.com/stainless-code/codemap/commit/ebd4c34ad7b13c573001aec4b3ada8fc3379d08e) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Agent-friendly CLI surface plus a schema v3 bump that tightens `NOT NULL` invariants. Existing `.codemap.db` files auto-rebuild on first open.
  - **New: `codemap validate [--json] [paths...]`** — diffs the on-disk SHA-256 of indexed files against `files.content_hash` and prints stale / missing / unindexed rows. Lets agents skip re-reads they don't need; exits `1` on any drift (git-status semantics)
  - **New: `codemap context [--compact] [--for "<intent>"]`** — emits a stable JSON envelope (project metadata, top hubs, recent markers, recipe catalog) for any agent or editor that wants the index in one cheap shot. `--for` runs lightweight intent classification (refactor / debug / test / feature / explore / other) and returns matched recipe ids plus a hint
  - **New: `codemap --performance`** flag — prints a per-phase timing breakdown (collect / parse / insert / index_create) and the top-10 slowest files by parse time during full rebuilds, for triaging giant or pathological inputs
  - **New: `-r` short alias for `codemap query --recipe`** + cleaner organized `codemap query --help` (sectioned flags, dynamic recipe-id padding, examples for both forms)
  - **New recipes**: `deprecated-symbols` (`@deprecated` JSDoc tag scan), `visibility-tags` (`@internal` / `@private` / `@alpha` / `@beta`), `files-hashes` (powers `validate`), `barrel-files` (top files by export count)
  - **Friendlier no-`.codemap.db` error**: `no such table: <X>` now rewrites to an actionable hint pointing at `codemap` / `codemap --full`, on both the JSON and human paths
  - **Public type surface**: new `IndexPerformanceReport`; `IndexRunStats.performance?` field; per-field JSDoc coverage on `IndexResult`, `IndexRunStats`, `ResolvedCodemapConfig`, all `db.ts` row interfaces (`FileRow`, `SymbolRow`, `ImportRow`, `ExportRow`, `ComponentRow`, `DependencyRow`, `MarkerRow`, `CssVariableRow`, `CssClassRow`, `CssKeyframeRow`, `CallRow`, `TypeMemberRow`), and `ParsedFile`
  - **Documentation**: README now leads with a "What you get" Grep/Read vs Codemap capability table and a "Daily commands" stripe; `docs/why-codemap.md` adds a "What Codemap is **not**" anti-pitch section and a scenario-keyed token-savings table (single lookup → 50-turn session) replacing the earlier hand-wave
  - **Stricter lint baseline**: enabled `prefer-const`, `consistent-type-specifier-style`, `consistent-type-definitions`, `no-confusing-non-null-assertion`, `no-unnecessary-{boolean-literal-compare,template-expression,type-assertion}`, `prefer-{includes,nullish-coalescing,optional-chain}`, and `unicorn/switch-case-braces`
  - **Schema v3 — tighter `NOT NULL` invariants**: every column whose `Row`-interface type was non-nullable is now `NOT NULL` in the SQLite DDL (`files.size`/`line_count`/`language`/`last_modified`/`indexed_at`, `symbols.line_start`/`line_end`/`signature`/`is_exported`/`is_default_export`, `imports.specifiers`/`is_type_only`/`line_number`, `exports.kind`/`is_default`, `components.hooks_used`/`is_default_export`, `markers.line_number`/`content`, `css_variables.scope`/`line_number`, `css_classes.is_module`/`line_number`, `css_keyframes.line_number`, `type_members.is_optional`/`is_readonly`). Existing v2 databases auto-rebuild via `createSchema()`'s version-mismatch detector — no manual action needed

## 0.2.2

### Patch Changes

- [`5f65c33`](https://github.com/stainless-code/codemap/commit/5f65c330d80bede97f4114820cb931bd5ac97a16) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Use vendor-neutral `.md` extension for agent rules in templates; Cursor integration remaps to `.mdc` at wiring time
  - `codemap agents init` now writes `.md` rule files to `.agents/rules/` (plain Markdown with YAML frontmatter)
  - Cursor target automatically renames rules to `.mdc` (required for frontmatter parsing); all other targets (Windsurf, Continue, Cline, Amazon Q) keep `.md`
  - `SKILL.md` now includes `name` and `description` frontmatter per the Agent Skills spec

## 0.2.1

### Patch Changes

- [`7f663be`](https://github.com/stainless-code/codemap/commit/7f663befa4ff45aafe9fd053c68fb929f49bf2eb) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Sync bundled agent rule template with schema v2: add `type_members`, `calls`, and `doc_comment` trigger patterns and query rows. Add golden scenarios and fixture coverage for both new tables.

## 0.2.0

### Minor Changes

- [#19](https://github.com/stainless-code/codemap/pull/19) [`53b2c52`](https://github.com/stainless-code/codemap/commit/53b2c5238fa7c1ccf4ee2081e524da13c5604f52) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Richer symbol metadata: generics, return types, JSDoc, type members, const values, symbol nesting, call graph
  - Signatures now include generic type parameters, return type annotations, and heritage clauses (extends/implements)
  - New `doc_comment` column on symbols extracts leading JSDoc comments
  - New `type_members` table indexes properties and methods of interfaces and object-literal types
  - New `value` column on symbols captures const literal values (strings, numbers, booleans, null)
  - New `parent_name` column on symbols tracks scope nesting; class methods/properties/getters extracted as individual symbols
  - New `calls` table tracks function-scoped call edges with `caller_scope` for qualified disambiguation (deduped per file)
  - Enum members extracted into `members` column as JSON
  - Performance: cached scope strings, hoisted hot-path regex, batch deletes, reduced redundant I/O, BATCH_SIZE 100→500
  - SCHEMA_VERSION bumped to 2

## 0.1.9

### Patch Changes

- [#17](https://github.com/stainless-code/codemap/pull/17) [`e962326`](https://github.com/stainless-code/codemap/commit/e962326991ae4f5a966d0e94cbfb7c3d69341f21) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix incremental detection reporting unchanged files as "changed" on every run when the working tree has uncommitted modifications. `getChangedFiles` now compares content hashes against the index before including candidates, so only truly modified files enter the indexing pipeline.

## 0.1.8

### Patch Changes

- [#15](https://github.com/stainless-code/codemap/pull/15) [`f2362f9`](https://github.com/stainless-code/codemap/commit/f2362f9d2b81398a1fa02415fc4a6ed0095d2923) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Fix three HIGH-severity bugs found via cross-audit triangulation, plus performance and docs improvements.

  **Bug fixes**

  - Add missing `onerror` handler on Bun Worker — prevents silent promise hang when a parse worker crashes
  - Require JSX return or hook usage for component detection — eliminates false positives (e.g. `FormatCurrency()` in `.tsx` files no longer indexed as a component)
  - Include previously-indexed files in incremental and `--files` modes — custom-extension files indexed during `--full` no longer silently go stale

  **Performance**

  - Batch CSS imports instead of inserting one-at-a-time (both full-rebuild and incremental paths)
  - Add `Map<string, Statement>` cache for `better-sqlite3` `run()`/`query()` — avoids ~2,000+ redundant `prepare()` calls on large projects
  - Hoist `inner.query()` in `wrap()` to prepare once per call instead of per `.get()`/`.all()`
  - Skip `PRAGMA optimize` on `closeDb` for read-only query paths

  **Docs**

  - Fix Wyhash → SHA-256 in architecture.md and SKILL.md (3 locations)
  - Correct `symbols.kind` values (`variable` → `const`, `type_alias` → `type`) and `exports.kind` values
  - Clarify `Database.query()` caching is Bun-only; Node statement cache via wrapper
  - Update architecture.md: component heuristic, statement cache, `closeDb` readonly, incremental/`--files` custom extensions
  - Update benchmark.md and golden-queries.md for enriched fixture

  **Testing**

  - Enrich `fixtures/minimal/` to cover all 10 indexed tables (CSS module, `@keyframes`, `@import`, non-component PascalCase export, FIXME marker)
  - Add 7 new golden scenarios (exports, css_variables, css_classes, css_keyframes, css_imports, markers-all-kinds, components-no-false-positives)

  **Cleanup**

  - Remove unused `analyzeDependencies: true` from CSS parser
  - Deduplicate `fetchTableStats` (was duplicated across `index-engine.ts` and `run-index.ts`)
  - Remove dead `eslint-disable-next-line` directives (oxlint doesn't enforce those rules)
  - Fix `SCHEMA_VERSION` comment (said "2", value is `1`)

## 0.1.7

### Patch Changes

- [#13](https://github.com/stainless-code/codemap/pull/13) [`13a2c14`](https://github.com/stainless-code/codemap/commit/13a2c14daa0dc555fe6dab7d318d2ccd8fdb32de) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Replace `fast-glob` with `tinyglobby` for Node include globs. Smaller dependency footprint; `expandDirectories: false` keeps matching aligned with the previous behavior.

## 0.1.6

### Patch Changes

- [`ca4b47a`](https://github.com/stainless-code/codemap/commit/ca4b47a39a09e3bc6a554258ad7a827157d261c6) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Shipped agent rules and skills now lead with **`codemap query --json`** (optional table output when **`--json`** is omitted). Add **`bun run benchmark:query`** to compare **`console.table`** vs JSON stdout size, plus integration tests for **`--json`** vs default output when **`.codemap.db`** is present. README and **`docs/`** (including **`benchmark.md`** § Query stdout) updated to match.

## 0.1.5

### Patch Changes

- [#10](https://github.com/stainless-code/codemap/pull/10) [`9d37bd5`](https://github.com/stainless-code/codemap/commit/9d37bd508ea39dae33b7ec0d4b8de72e03d2e849) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Agent templates (`templates/agents/`)**
  - Align **`codemap.mdc`** and **`skills/codemap/SKILL.md`** with the current **`codemap query --json`** contract (bootstrap / DB / SQL failures, **`process.exitCode`**).
  - SKILL: **`QUERY_RECIPES`**-aligned fan-out SQL examples and bundled-recipe determinism note.

## 0.1.4

### Patch Changes

- [#8](https://github.com/stainless-code/codemap/pull/8) [`889ed5b`](https://github.com/stainless-code/codemap/commit/889ed5b695823e9a57f133c9643af9dbb3e89236) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **Query CLI**

  - **`codemap query --json`**: print a JSON array of result rows to stdout (and **`{"error":"…"}`** on SQL errors) for agents and automation. Document that the query subcommand does **not** cap rows — use SQL **`LIMIT`** for bounded results. Update bundled agent rule and skill with **`--json`** preference, verbatim structural answers, and generic SQL recipes (fan-out + sample targets).

  - **`codemap query --recipe <id>`** for bundled read-only SQL so agents can run common structural queries without embedding SQL on the command line. **`--json`** works with recipes the same way as ad-hoc SQL. Bundled ids include dependency **`fan-out`** / **`fan-out-sample`** / **`fan-out-sample-json`** (JSON1 **`json_group_array`**) / **`fan-in`**, index **`index-summary`**, **`files-largest`**, React **`components-by-hooks`** (comma-based hook count, no JSON1), and **`markers-by-kind`**. The benchmark suite uses the **`fan-out`** recipe SQL for an indexed-path scenario; docs clarify that recipes add no extra query cost vs pasting the same SQL.

  - **Recipe discovery (no index / DB):** **`codemap query --recipes-json`** prints all bundled recipes (**`id`**, **`description`**, **`sql`**) as JSON. **`codemap query --print-sql <id>`** prints one recipe’s SQL. **`listQueryRecipeCatalog()`** in **`src/cli/query-recipes.ts`** is the single derived view of **`QUERY_RECIPES`** for the JSON output.

  **Golden tests**

  - **`bun run test:golden`**: index **`fixtures/minimal`**, run scenarios from **`fixtures/golden/scenarios.json`**, and compare query JSON to **`fixtures/golden/minimal/`**. Use **`bun scripts/query-golden.ts --update`** after intentional fixture or schema changes. Documented in **benchmark.md** and **CONTRIBUTING**.

  **Query robustness**

  - With **`--json`**, **`{"error":"…"}`** is printed for invalid SQL, database open failures, and **`codemap query`** bootstrap failures (config / resolver setup), not only bad SQL. The CLI sets **`process.exitCode`** instead of **`process.exit`** so piped stdout is not cut off mid-stream.

  **Benchmark & `CODEMAP_BENCHMARK_CONFIG`**

  - Each **`indexedSql`** in custom scenario JSON is validated as a single read-only **`SELECT`** (or **`WITH` … `SELECT`**) — DDL/DML and **`RETURNING`** are rejected before execution.
  - Config file paths are resolved from **`process.cwd()`** (see **benchmark.md**). **`traditional.regex`** strings are developer-controlled (local JSON); **`files`** mode compiles the regex once per scenario.
  - Overlapping **globs** in the traditional path are **deduplicated** so **Files read** / **Bytes read** count each path once.
  - The default **components in `shop/`** scenario uses a **`LIKE`** filter aligned with the traditional globs under **`components/shop/`** (**\*.tsx** and **\*.jsx**, matching **`components`** rows from the parser) and avoids unrelated paths such as **`workshop`**.

  **Recipes (determinism)**

  - Bundled recipe SQL adds stable secondary **`ORDER BY`** columns (and orders inner **`LIMIT`** samples) so **`--recipe`** / **`--json`** output does not vary on aggregate ties.

  **External QA**

  - **`bun run qa:external`**: **`--max-files`** and **`--max-symbols`** must be positive integers (invalid values throw before indexing).

## 0.1.3

### Patch Changes

- [#6](https://github.com/stainless-code/codemap/pull/6) [`ad29694`](https://github.com/stainless-code/codemap/commit/ad2969481d4bd4e60d4f29818e4f1e64986216f9) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Align shipped agent templates with the published CLI (`codemap`, `npx @stainless-code/codemap`, …). Keep this repository’s `.agents/` rule and skill dev-oriented (`bun src/index.ts`). Remove the redundant `agents-first-convention` template. Document the dev vs `templates/agents/` split in `templates/agents/README.md` and `docs/agents.md`.

## 0.1.2

### Patch Changes

- [#4](https://github.com/stainless-code/codemap/pull/4) [`0a9d829`](https://github.com/stainless-code/codemap/commit/0a9d82935e775edfb942029c03b8a427f18f9e71) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - **`codemap agents init`:** For Git repos, ensure **`.codemap.*`** is in **`.gitignore`** (create the file or append the line once). **`--force`** removes only template file paths (same relpaths under **`.agents/rules/`** and **`.agents/skills/`** as **`templates/agents`**) before merging; other files under **`.agents/`**, **`rules/`**, or **`skills/`** are kept. **`--interactive` / `-i`** — pick IDE integrations (Cursor, GitHub Copilot, Windsurf, Continue, Cline, Amazon Q, **`CLAUDE.md`**, **`AGENTS.md`**, **`GEMINI.md`**) and symlink vs copy for rule mirrors; requires a TTY. Unknown positional arguments (e.g. `interactive` without `--interactive`) are rejected. Depends on **`@clack/prompts`**.

  **Docs:** **[`docs/agents.md`](https://github.com/stainless-code/codemap/blob/main/docs/agents.md)**; **[`docs/README.md`](https://github.com/stainless-code/codemap/blob/main/docs/README.md)** index updated. Root **[`.gitignore`](https://github.com/stainless-code/codemap/blob/main/.gitignore)** uses a single **`.codemap.*`** line.

## 0.1.1

### Patch Changes

- [#1](https://github.com/stainless-code/codemap/pull/1) [`b366c53`](https://github.com/stainless-code/codemap/commit/b366c532999800a1c0bb6e81aa68e6e8867baf83) Thanks [@SutuSebastian](https://github.com/SutuSebastian)! - Consolidate docs (index hub, packaging/Releases, benchmark vs external root), point `.changeset/README` at packaging, and add `clean` / `check-updates` npm scripts.

## 0.1.0

### Minor Changes

- Initial release (**0.1.0**): structural SQLite index, CLI (`codemap`, `query`), programmatic API, Zod-validated `codemap.config`, Bun and Node support.
