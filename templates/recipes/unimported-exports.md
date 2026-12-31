---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - name
  - kind
  - re_export_source
params:
  - name: path_prefix
    type: string
    required: false
    default: ""
    description: Optional file_path prefix, for example a folder such as apps/web/ (default ""; a literal prefix, not a LIKE pattern)
  - name: row_limit
    type: number
    required: false
    default: 50
    no_limit: -1
    description: Maximum rows to return (default 50; -1 for all)
  - name: include_known_uses
    type: boolean
    required: false
    default: true
    description: When false, leave out exports that their own file uses (`used` = `in_own_file`).
  - name: count_test_imports
    type: boolean
    required: false
    default: true
    description: When false, an import from a test file is no use, so exports that only tests import are listed too. Exports of test files are left out.
  - name: file_path
    type: string
    required: false
    default: ""
    description: Only the exports of this file (default "" for all files)
  - name: include_uncertain
    type: boolean
    required: false
    default: false
    description: When true, also list exports that something else may use (`used` = `possibly`) or of which codemap can't know it (`unknown`)
actions:
  - type: review-uses
    auto_fixable: false
    description: "No import of this export was found, and `why` says what was. `only_in_own_file`: other files don't use it, so `export` (in Python its place in `__all__`) can go, the code can't. With `used` = `possibly` or `unknown`, look at `seen_at` before you remove it. With `kind` = `re-export` the row is the re-export, not the original."
---

Exports that nothing imports, with how sure that is and what may still use them.

For a report, save the surface with `codemap query --surface .codemap/surfaces/review.json --recipe unimported-exports`, put each finding's `[codemap:sig_...]` token next to its claim in the report itself, and check with `codemap verify` (see `codemap skill citations`).

Named imports count by their exported name, including when the consumer uses an alias. Imports through named and star re-exports count when the barrel chain resolves to the original export.

A `radio.d.ts` says what `radio.js` beside it has, so an export of the `.d.ts` also counts as used if an import takes that name from the `.js`.

After `import * as radio from "./radio"`, only what the code takes from `radio` counts:

- `radio.play`, `radio["play"]`, `const { play } = radio`, `(radio as any).play`, `spyOn(radio, "play")`, `vi.mocked(radio).play` and `{ play } as Partial<typeof radio>` count for `play`.
- A place that hands on the whole object counts for all its exports except the types: `use(radio)`, `{ ...radio }`, `radio[key]`, `typeof radio` as a type. Codemap can't tell what is used there, so `why` is `handed_on`.
- `export { radio }`, or `export * as radio from "./radio"`, counts for what the importers take from it.

The same goes for `await import("./radio")`, `import("./radio").then(…)` and `require("./radio")`. When the loaded module isn't in a variable of its own, as in `lazy(() => import("./radio"))`, it counts as handed on. `vi.mock(import("./radio"))` uses only the path.

These count too:

- **In types:** `import("./radio").Station` counts for `Station`, `typeof import("./radio")` for all values.
- **In tests:** `vi.importActual("./radio")` and `jest.requireActual("./radio")` count like `import()`; `count_test_imports=0` leaves them out. Inside a mock of the same path they count for nothing, and neither does `importOriginal`: `vi.mock("./radio", async (importOriginal) => …)` only hands the exports back to the files that import them. `codemap impact` does name what such a mock calls.
- **Paths with a variable:** ``import(`./stations/${name}.ts`)`` counts for all values of every file that it can load, also written as `"./stations/" + name + ".ts"`. The same goes for `import(path)` after `const path = "./radio"` in the same file. Only paths that start with `./` or `../` are followed, and a variable stands for one part of the path. Any other path, such as `import(settings.path)`, can load a file that is listed here.

In `.svelte`, `.astro` and `.mdx` files, and in a `.vue` file with a template in another language, Codemap reads the imports and nothing else, so an import of a name there counts as a use, and `import * as radio` as `not_followed`. A name that only a template uses, such as a component that a plugin imports by itself, is not known: its export is listed here. For the folders that Nuxt offers to all files, `used` is `possibly`.

## What to do with a row

- **`used` = `in_own_file`:** its own file needs it, and only the word `export` is extra. `codemap apply remove-export-keyword` takes it away, and lists with a reason what it leaves alone. In Python there is no such word, so these rows are left out and counted, unless `__all__` names them (`why` = `only_in_all`). A name with a `_` in front is only for its own file. It has a row, with the `kind` `internal`, if that doesn't use it either.
- **`used` = `no`:** nothing uses the code. Look at it, and delete it if that is right.

## How sure a row is

`used` says whether something uses the export: `no`, `in_own_file`, `possibly`, or `unknown` if codemap can't know it. `why` gives the reason, and `seen_at` the place that says so, as `file:line`. Only rows with `no` and `in_own_file` are listed, unless you pass `include_uncertain=1`.

| `used`        | `why`                      | Meaning                                                                                                                                                                                                                                                                    |
| ------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `used`        | `why`                      | Meaning                                                                                                                                                                                                                                                                    |
| `no`          | `no_use_found`             | Nothing uses it                                                                                                                                                                                                                                                            |
| `in_own_file` | `only_in_own_file`         | Other files don't use it, so `export` can go, the code can't. `seen_at` is its first use                                                                                                                                                                                   |
| `in_own_file` | `only_in_all`              | Only in Python: `__all__` names it, and other files don't use it. The line in `__all__` can go, the code can't                                                                                                                                                             |
| `possibly`    | `file_not_imported`        | Nobody imports its file. What loads the file by its name can read all of it: a migration, a plugin, the setup of a test tool                                                                                                                                               |
| `possibly`    | `passed_on`                | Another file names it to pass it on, and nobody takes it from there. That row comes first: without it, this one is unused. Or a file that nobody imports passes it on                                                                                                      |
| `possibly`    | `import_leads_nowhere`     | An import asks for this name, and its file isn't there. The path of the import fits this file                                                                                                                                                                              |
| `possibly`    | `other_condition`          | An import takes it under a condition of a `package.json`, such as `browser` in `"#state": { "browser": "./client.js", "default": "./server.js" }`. codemap follows that import to the file of another condition                                                            |
| `possibly`    | `behind_link`              | Only in Go: a symbolic link brings its file, or a file that may use it, into another package. codemap doesn't follow links. `seen_at` is the link                                                                                                                          |
| `possibly`    | `called_by_other_code`     | Only in Go: C, WebAssembly, assembly or the linker knows it by name. `seen_at` is the line, such as `//export`, `//go:wasmexport`, `//go:linkname` or `CALL ·add(SB)`                                                                                                      |
| `possibly`    | `named_in_text`            | A string, a config or the documentation names it: `["useEvent"]`, `"app.tasks.clean"`, `handler: src/server.run`, or a page in Markdown that shows how to import it. Only a name that is no ordinary word counts, and a string in a test doesn't                           |
| `possibly`    | `called_on_unknown_object` | A call of this name leads nowhere, or a use is on an object of which nobody knows the class, such as `store.save()` or `settings.PAGE_SIZE`                                                                                                                                |
| `possibly`    | `named_by_computed_name`   | Code may put its name together: `` `createLazy${kind}Component` `` fits `createLazyIfComponent`. In Python also `globals()[name]` or `eval(text)`, and a fixture that a test asks for this way                                                                             |
| `possibly`    | `registered_by_base`       | Its base class may keep a list of its subclasses, such as a Django model, or one with a metaclass or `__init_subclass__`                                                                                                                                                   |
| `possibly`    | `same_name_in_folder`      | Most files of the folder have one of that name, such as `Command`, or several files the same name that hardly any code uses, such as `def setup(bot)`. So code may load them all and ask each for it                                                                       |
| `possibly`    | `does_something_itself`    | Only for files: nobody imports it, and it does something when it runs, so it may be a script. In TypeScript only if it exports nothing                                                                                                                                     |
| `possibly`    | `loaded_by_framework`      | Nuxt offers it to all files by its name, without an import. `seen_at` is what says that this is Nuxt                                                                                                                                                                       |
| `possibly`    | `looks_like_config`        | Its file is beside a `package.json` and only gives away one object, as the config of a tool does                                                                                                                                                                           |
| `possibly`    | `test_data`                | Its file is in a folder such as `fixtures` or `__mock__`, and no other code imports it                                                                                                                                                                                     |
| `possibly`    | `package_without_start`    | Only for files: codemap knows nothing that starts this package, not even a test. `seen_at` is its `package.json`. In Python, nothing in the folder is in use                                                                                                               |
| `unknown`     | `syntax_error`             | Its file is broken, so codemap knows only a part of it. `seen_at` is the first error                                                                                                                                                                                       |
| `unknown`     | `called_from_outside`      | A package, a framework or a command offers it to somebody outside of the code. Also when codemap doesn't find the source of the file where a published package begins. `possibly` for an `index`, `main`, `mod` or `public-api` of a published package that names no entry |
| `unknown`     | `in_public_package`        | Only in Python: others may install the package, and it is one of the names that they can use. `seen_at` is the manifest that builds it. See [Is it a public package?](#is-it-a-public-package)                                                                             |
| `unknown`     | `handed_on`                | The code hands on the whole module, as in `use(radio)`, or imports the file as text, so nobody can tell what it takes                                                                                                                                                      |
| `unknown`     | `loaded_by_computed_name`  | Code loads the file by a name that it puts together when it runs, such as ``import(`./pages/${name}.ts`)``                                                                                                                                                                 |
| `unknown`     | `has_decorator`            | A decorator gets it and may keep it, such as `@app.route`                                                                                                                                                                                                                  |
| `unknown`     | `called_by_test_tool`      | The test tool finds it by its name. `possibly` for `setup` and `teardown` in TypeScript, for what a `conftest.py` takes with `import *`, and for the exports of a type test such as `price.test-d.ts`, with which TypeScript checks that it can name a type                |
| `unknown`     | `member`                   | It is a member, and codemap doesn't follow the uses of members                                                                                                                                                                                                             |
| `unknown`     | `not_followed`             | It is in a language, or taken by a part of a file, whose names codemap doesn't follow, such as the markup of a `.svelte` file                                                                                                                                              |

`loaded_by_computed_name` is `possibly` if a string has the path of the file, as in `resolve(folder, "runtime/server")`, `join(__dirname, "lib", "helpers.js")` or `globalSetup: ["./test/setup.ts"]`, and if the path is not known at all, as in `import(path)`. Then it counts only for values, not for types, below the `package.json` of the file with this `import()`: for a name that this file takes from some object, as in `loaded.serve`, and for one that three or more files of the same name export, such as `serve` in each `serve.ts`. It counts for a whole file if this code looks for its name, as in `walk("src/api", (name) => name === "contract.ts")`.

The recipes `exported-functions-without-callers` and `unreached-files` have the same three columns, but never `in_own_file`: a function that its own file calls is used.

How many others there are, and why, comes with the answer: as a sentence, and for programs as `{"count": 23, "why": {"handed_on": 23}, "show_with": "include_uncertain=1"}`. With `--json` that is a line on stderr that starts with `@codemap/left-out`, with `--summary`, `--group-by` and `--baseline` a key `left_out`, over MCP a block `@codemap/left-out`, over HTTP the header `X-Codemap-Left-Out`.

## Is it a public package?

In Python, a `pyproject.toml` with a `[build-system]` or a `setup.py` builds a package, but new applications have that too. So codemap looks for what says that others install it. The first of these that is there decides:

1. The classifier `Private :: Do Not Upload`, or `package-mode = false` of Poetry: nobody does.
2. A command that uploads packages, such as `uv publish`, `twine upload` or `gh-action-pypi-publish`, in a workflow, a script or the notes on releases, or a README with `pip install <name>`: others do.
3. No classifiers at all: nobody does.
4. A `Dockerfile`, a script or a config that starts an app of the package, `uvicorn shop.main:app`: nobody does.
5. Otherwise others do.

In a public package, everything that others can use has `why` = `in_public_package`. Names and modules with a `_` in front ask others to leave them alone, so the list has them like in any other code. The same goes for tests, and for folders such as `docs` and `scripts` beside the package. If the answer took a package for the wrong thing, the message says how to change it.

## Reading the results

- **A file that nobody imports** is a question of its own: [`unreached-files`](unreached-files.md) says whether anything leads to it. This list is about exports of files that are in use.
- **Is `called_from_outside` wrong?** A package without `"private": true` in its `package.json` counts as published, and so does one with a `publishConfig`. The exception is a package of a private workspace whose entries are TypeScript sources and that has no `files`, `publishConfig` or `bin`, because Node can't run it once it is installed. If nobody else installs it, add that line, and its unused exports are listed.
- **`kind`** `re-export` is a re-export that no import goes through, for example a line in an `index.ts` that nobody needs. The original export has its own row when nothing imports it either. The name `*` stands for `export * from`; it is listed only when no import takes a name through it.
- **`exported_by`** says who can load the name from outside: a file that a `package.json` names in `exports`, `main`, `module` or `types`, or an entry file (see below). The file exports the name directly or through any number of re-exports, `export *` included. `public package` and `entry file` are the reason for `called_from_outside`. `private package`: that `package.json` has `"private": true` or no `name`, so an export that nothing imports is unused. Null: neither leads to the name. A package that exports `"./*"` makes every file public.
- **`is_default`** is 1 for `export default`.

Rows come in this order: `no_use_found`, `only_in_own_file`, `possibly`, `unknown`. `include_known_uses=false` leaves out `only_in_own_file`.

If the list is cut at `row_limit`, a message names the total. Other messages say that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install, or when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files: code that only these use is then listed too. If code loads a file by a path that only the running program knows, a message names the first such place. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

An alias counts when a code file of the project has the path behind it, so a missing generated file, an image or a module that a framework makes up gives no message. When a `tsconfig.json` needs a file that doesn't exist yet, such as `.svelte-kit/tsconfig.json` or `.nuxt/tsconfig.app.json`, the message names it.

Exports that a file sets with `module.exports` or `exports.name` are not known. If the project has such files, a message names them. A gate on this recipe fails when they outnumber the files with ES exports.

```bash
codemap query --recipe unimported-exports
codemap query --recipe unimported-exports --params path_prefix=apps/web/,row_limit=200
codemap query --recipe unimported-exports --params file_path=src/utils.ts
codemap query --recipe unimported-exports --params include_known_uses=false,count_test_imports=false
```

What do only tests use? The rows that `count_test_imports=false` adds. What test files export, such as shared helpers, is left out then. A test file is one that the view `test_files` lists, for example everything in a folder `test`, `tests` or `__tests__`.

## Entry files

An entry file is one that something loads without an import: in the places below, or by a pattern of `entryFiles` in the Codemap config. Its exports are `unknown`, because names such as `metadata` or `GET` in Next.js are read by the framework. What such a file re-exports counts too, so a schema that a tool reads through `db/index.ts` needs only that file in `entryFiles`.

- `page`, `layout` and `route` files below an `app/` folder, and SvelteKit's `+page`, `+layout`, `+server` and `+error` files.
- In a Next.js app, next to a `next.config.*` or in a package that imports `next`: everything in `pages/` and `src/pages/`, and the other special files in `app/` and `src/app/`, such as `loading` or `sitemap`; also `middleware`, `proxy`, `instrumentation` and `mdx-components` in its folder or in `src/`.
- For each framework below, next to its config or in a package that declares it. A file without a folder is one with this name and any ending.

  | Framework              | Files                                                                                                                                                                            |
  | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Astro                  | `src/pages/`, `src/middleware`, `src/content`, `src/live`, `src/actions/index`, `src/content/config`                                                                             |
  | Cypress                | `cypress/e2e/`, `cypress/integration/`, `cypress/support/` and `cypress/plugins/` (what Cypress loads there), `*.cy.*`                                                           |
  | Docusaurus             | `src/pages/`, `src/theme/`                                                                                                                                                       |
  | Expo, React Native     | `App`, `index`; with Expo Router `app/`, `src/app/`                                                                                                                              |
  | Fresh                  | `routes/`, `islands/`, `main`, `dev`, `client`                                                                                                                                   |
  | Gatsby                 | `src/pages/`, `src/api/`, `gatsby-node`, `gatsby-browser`, `gatsby-ssr`                                                                                                          |
  | Nitro, also in Nuxt    | in `server/`: `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/`, `modules/`, `utils/`; without Nuxt also at the top: `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/` |
  | Nuxt                   | `app`, `error`, `pages/`, `layouts/`, and the top of `plugins/` and `middleware/`, each also in `app/`; the top of `modules/`; `app/router.options`                              |
  | Qwik                   | `src/root`, `src/entry.*`, `src/routes/`                                                                                                                                         |
  | React Router, Remix    | `app/root`, `app/routes`, `app/routes/`, `app/entry.*`                                                                                                                           |
  | SolidStart             | `src/app`, `src/entry-client`, `src/entry-server`, `src/routes/`                                                                                                                 |
  | SvelteKit              | `src/env.*`, `src/hooks.*`, `src/params/`, `src/service-worker`, `src/instrumentation.*`                                                                                         |
  | TanStack Router, Start | `src/routes/`; with Start also `client`, `router`, `server`, `ssr` and `start` in `src/`, all of it also in `app/`                                                               |

- Functions of a host: `api/` next to a `vercel.json`, `functions/` next to a `wrangler.*`, `netlify/functions/`, `netlify/edge-functions/` and `supabase/functions/`.
- `*.stories.*` files, of which Storybook reads every export.
- Everything in a folder `__mocks__`, which Jest and Vitest load in place of the module.
- `*.config.*` in the project root or next to a `package.json`, `content.config.*` in the `src/` of an Astro app, and in any folder the configs of `vitest`, `jest`, `playwright`, `eslint`, `oxlint`, `prettier`, `stylelint` and `lint-staged`.
- Files that a tool finds by the name: names that start with a dot, everything in `.storybook/` and `.vitepress/`, `gulpfile.*`, `Gruntfile.*`, `vitest.workspace.*`, `*.bench.*`, `*.check.*` in a folder `__checks__`, and `_meta.*` in a package that declares `nextra`.

## Tuning axes for project-local overrides

- **Leave out re-exports** — add `AND e.is_re_export = 0` to `unimported` if you only want the original exports.
