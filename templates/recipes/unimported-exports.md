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
    description: When false, leave out rows with used_in_file = 1, is_entry_file = 1, or exported_by 'public package' or 'entry file'.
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
    description: When true, also list exports that something else may use (`used` = `possibly`) or of which codemap can't know it (`unknown`). For now this is about Python; exports of TypeScript and JavaScript are all listed.
actions:
  - type: review-uses
    auto_fixable: false
    description: "No import of this export was found. `why` = `only_in_own_file`: other files don't use it, so `export` (in Python its place in `__all__`) can go, the code can't. `exported_by`: a file that a `package.json` names, or an entry file, exports it, so code outside this repository or a tool can use it. With `kind` = `re-export` the row is the re-export, not the original. `is_entry_file` = 1: something loads the file without an import and may read the name; `entry_rule` says whether a built-in rule or the `entryFiles` setting knows that. `reason` and `evidence_json` say what was looked at."
---

Exports without a detectable importer, with evidence for reviewing candidates.

For a report, save the surface with `codemap query --surface .codemap/surfaces/review.json --recipe unimported-exports`, put each finding's `[codemap:sig_...]` token next to its claim in the report itself, and check with `codemap verify` (see `codemap skill citations`).

Named imports count by their exported name, including when the consumer uses an alias. Imports through named and star re-exports count when the barrel chain resolves to the original export.

After `import * as radio from "./radio"`, only what the code takes from `radio` counts:

- `radio.play`, `radio["play"]`, `const { play } = radio`, `(radio as any).play`, `spyOn(radio, "play")`, `vi.mocked(radio).play` and `{ play } as Partial<typeof radio>` count for `play`.
- A place that hands on the whole object counts for all its exports except the types: `use(radio)`, `{ ...radio }`, `radio[key]`, `typeof radio` as a type. Codemap can't tell what is used there. A message says how many exports are left out for that reason alone, and names the places. Up to 10 exports, or those of one file, it names one by one.
- `export { radio }`, or `export * as radio from "./radio"`, counts for what the importers take from it.

The same goes for `await import("./radio")`, `import("./radio").then(…)` and `require("./radio")`. When the loaded module isn't in a variable of its own, as in `lazy(() => import("./radio"))`, it counts as handed on. `vi.mock(import("./radio"))` uses only the path.

These count too:

- **In types:** `import("./radio").Station` counts for `Station`, `typeof import("./radio")` for all values.
- **In tests:** `vi.importActual("./radio")` and `jest.requireActual("./radio")` count like `import()`; `count_test_imports=0` leaves them out. Inside a mock of the same path they count for nothing, and neither does `importOriginal`: `vi.mock("./radio", async (importOriginal) => …)` only hands the exports back to the files that import them. `codemap impact` does name what such a mock calls.
- **Paths with a variable:** ``import(`./stations/${name}.ts`)`` counts for all values of every file that it can load, also written as `"./stations/" + name + ".ts"`. The same goes for `import(path)` after `const path = "./radio"` in the same file. Only paths that start with `./` or `../` are followed, and a variable stands for one part of the path. Any other path, such as `import(settings.path)`, can load a file that is listed here.

In `.vue`, `.svelte`, `.astro` and `.mdx` files Codemap reads the imports and nothing else, so an import there counts as a use. A name that only a template uses, such as a component that a plugin or Nuxt imports by itself, is not known: its export is listed here.

## How sure a row is

`used` says whether something uses the export: `no`, `possibly`, or `unknown` if codemap can't know it. `why` gives the reason, and `seen_at` the place that says so, as `file:line`.

| `used`     | `why`                      | Meaning                                                                                                                                               |
| ---------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no`       | `no_use_found`             | Nothing uses it                                                                                                                                       |
| `no`       | `only_in_own_file`         | Other files don't use it, so `export` can go, the code can't                                                                                          |
| `possibly` | `named_in_text`            | A string, a config or the documentation names it, such as `"app.tasks.clean"`                                                                         |
| `possibly` | `import_leads_nowhere`     | An import asks for this name, and its file isn't there                                                                                                |
| `possibly` | `called_on_unknown_object` | A use of this name on an object of which nobody knows the class, such as `store.save()` or `settings.PAGE_SIZE`                                       |
| `possibly` | `passed_on`                | A file passes it on, and nobody takes it from there                                                                                                   |
| `possibly` | `named_by_computed_name`   | Its file asks for its own names by one that it puts together, such as `globals()[name]` or `eval(text)`, or a test does it for fixtures               |
| `possibly` | `registered_by_base`       | Its base class may keep a list of its subclasses, such as a Django model, or one with a metaclass or `__init_subclass__`                              |
| `possibly` | `same_name_in_folder`      | Most files of the folder have one of that name, such as `Command`, so code may load them all and ask each for it                                      |
| `possibly` | `does_something_itself`    | Only for files: nobody imports it, and it does something when it runs, so it may be a script                                                          |
| `unknown`  | `syntax_error`             | Its file is broken, so codemap knows only a part of it                                                                                                |
| `unknown`  | `has_decorator`            | A decorator gets it and may keep it, such as `@app.route`                                                                                             |
| `unknown`  | `called_from_outside`      | A package, a framework or a command offers it to somebody outside of the code. `possibly` if it lies in a module or folder whose name begins with `_` |
| `unknown`  | `called_by_test_tool`      | The test tool finds it by its name                                                                                                                    |
| `unknown`  | `loaded_by_computed_name`  | Code loads the file by a name that it puts together when it runs, such as `f"plugins.{name}"`                                                         |
| `unknown`  | `member`                   | It is a member, and codemap doesn't follow the uses of members                                                                                        |
| `unknown`  | `not_followed`             | It is in a language, or in a part of a file, whose names codemap doesn't follow                                                                       |

The recipes `exported-functions-without-callers` and `unreached-files` have the same three columns, but never `only_in_own_file`: a function that its own file calls is used.

In a project with Python, rows of Python files with another `used` than `no` are left out unless you pass `include_uncertain=1`. How many others there are, and why, comes with the answer: as a sentence, and for programs as `{"count": 23, "why": {"has_decorator": 23}, "show_with": "include_uncertain=1"}`. With `--json` that is a line on stderr that starts with `@codemap/left-out`, with `--summary`, `--group-by` and `--baseline` a key `left_out`, over MCP a block `@codemap/left-out`, over HTTP the header `X-Codemap-Left-Out`.

## Reading the results

- **`used_in_file`** is 1 when the file itself uses the name outside its declaration. Then only the keyword `export` is extra, not the code.
- **`kind`** `re-export` is a re-export that no import goes through, for example a line in an `index.ts` that nobody needs. The original export has its own row when nothing imports it either. The name `*` stands for `export * from`; it is listed only when no import takes a name through it.
- **`exported_by`** says who can load the name from outside: a file that a `package.json` names in `exports`, `main`, `module` or `types`, or an entry file (see below). The file exports the name directly or through any number of re-exports, `export *` included. `private package`: that `package.json` has `"private": true` or no `name`, so an export that nothing imports can still be unused. `public package`: it doesn't, so other projects can use the name. `entry file`: something loads the file without an import and may read the name. When several apply, it says `public package` first, then `entry file`. Null: neither leads to the name. A package that exports `"./*"` makes every file public.
- **`is_entry_file`** is 1 when a framework, or something that `entryFiles` in the config names, loads the file. Names that the framework reads, such as `metadata` or `GET` in Next.js, are in use.
- **`no_direct_import`** means the recipe found no resolved importer or matching evidence.
- **`reexport_chain_possible`** identifies a re-export path in `evidence_json`. A barrel can expose a name without any consumer importing it. Chains that cannot be resolved completely may also leave candidates in the results.
- **`unresolved_import_blind_spot`** lists unresolved named imports in `evidence_json` when the imported name matches. A different module can export the same name. Unresolved namespace imports supply no name hint.

Rows come in this order: no known use, used in their own file, exported by a public package or an entry file, own exports of entry files. `include_known_uses=false` lists only the first group. Default exports are excluded because frameworks often load them without a visible import.

If the list is cut at `row_limit`, a message names the total. Other messages say that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install, or when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files: code that only these use is then listed too. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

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

`is_entry_file` is 1 for a file that something loads without an import. `entry_rule` says how Codemap knows that: `built-in` for the places below, `setting` for a pattern of `entryFiles` in the Codemap config. When both apply, it says `built-in`. What such a file re-exports counts too: the original export has `exported_by` = `entry file`, so a schema that a tool reads through `db/index.ts` needs only that file in `entryFiles`.

- `page`, `layout` and `route` files below an `app/` folder, and SvelteKit's `+page`, `+layout`, `+server` and `+error` files.
- In a Next.js app, next to a `next.config.*` or in a package that imports `next`: everything in `pages/` and `src/pages/`, and the other special files in `app/` and `src/app/`, such as `loading` or `sitemap`; also `middleware`, `proxy`, `instrumentation` and `mdx-components` in its folder or in `src/`.
- In a package that declares `@sveltejs/kit`: `src/hooks`, `src/hooks.server`, `src/hooks.client`, `src/params` and everything in `src/params/`.
- Next to an `astro.config.*`: `src/pages/`. Next to a `react-router.config.*` or `remix.config.*`: `app/routes/`.
- In `server/` next to a `nuxt.config.*` or `nitro.config.*`, or in a package that declares `nitro` or `nitropack`: `api/`, `routes/`, `middleware/`, `plugins/`, `tasks/`, `modules/` and `utils/`.
- `*.stories.*` files, of which Storybook reads every export.
- Everything in a folder `__mocks__`, which Jest and Vitest load in place of the module.
- `*.config.*` in the project root or next to a `package.json`, `content.config.*` in the `src/` of an Astro app, and in any folder the configs of `eslint`, `oxlint`, `prettier`, `stylelint` and `lint-staged`.
- Files that a tool finds by the name: names that start with a dot, everything in `.storybook/`, `gulpfile.*`, `Gruntfile.*`, `vitest.workspace.*`, `*.bench.*`, `*.check.*` in a folder `__checks__`, and `_meta.*` in a package that declares `nextra`.

## Tuning axes for project-local overrides

- **Leave out re-exports** — add `AND e.is_re_export = 0` to `unimported` if you only want the original exports.
