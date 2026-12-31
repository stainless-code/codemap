---
anchor: global
category: Usage & boundaries
identity:
  - file_path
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
  - name: include_uncertain
    type: boolean
    required: false
    default: false
    description: When true, also list files that something may load after all (`used` = `possibly` or `unknown`)
actions:
  - type: review-uses
    auto_fixable: false
    description: "No entry file leads to this file, over imports or over a path in a script, config or string. `unreached_importers`: how many other files of this kind import it; they belong together. `named_in`: a comment, a document or another unreached file that names it. Before deleting it, ask whether somebody runs it by hand and whether something finds it by its folder; name such files in `entryFiles` of the Codemap config."
---

Files that no entry file reaches, with their size and what still names them.

A file is reached when a chain of imports or names leads to it from a file that something loads without an import. The list says what was found, not what to delete.

## Reading the results

- **`file_path`** and **`line_count`** say which file, and how much code it holds.
- **`used`**, **`why`** and **`seen_at`** say how sure that is, with the words that [`unimported-exports`](unimported-exports.md) explains. Only files with `used` = `no` are listed, unless you pass `include_uncertain=1`, and the answer says how many others there are. The others are:
  - **`named_in_text`:** code has the path in a string, and nobody can tell what it does with it, such as `editFile("src/a.ts")`. Also the end of a path, as in `resolve(appDir, "plugins/router")`, and a name such as `"entry.async"` or `"dev-only"` in code that puts paths together. In another package, a file counts only if the name stands in the `join` or `resolve` itself. The same for all files in a folder that code puts together, as in `join(__dirname, "../db/migrations")`, or that an option names, as in `pagesDir: "site/pages"`, and for those that fit a pattern in a call such as `glob(["src/run/**/*.ts"])`. An alias for imports is no such folder. In a JSON, TOML or YAML file too, as in `"rulesDirectory": ["./tools/rules"]` or `email dev --dir src/emails`, but not in a `tsconfig.json`. A folder also stands for its `index` file, as in `"factory": "./src/add"` or `"@theme/ListPage"`. With ``join(base, "workers", `${name}.js`)``, files in `workers/` count if the package has only one such folder.
  - **`import_leads_nowhere`:** an import that nobody could follow has this path at its end.
  - **`other_condition`:** an import leads here under a condition of a `package.json`, such as `browser`, and codemap follows it to the file of another one.
  - **`loaded_by_computed_name`:** code loads a path that is only known when it runs, as in `import(path)`, and it, or a file that it imports, looks for this file name: `name === "contract.ts"`, `".route.ts"` or `"**/*.route.ts"`. Files with an ordinary name such as `index.ts` or `types.ts` count only in a folder that the same code names.
  - **`looks_like_config`:** the file is beside a `package.json`, or its name has `.config.` in it, and it only gives away one object, as in `export default defineConfig({ … })`. Tools look there for their config, each for its own name.
  - **`test_data`:** the file is in a folder such as `fixtures`, `testdata` or `__mock__`, which tests read as files.
  - **`loaded_by_computed_name`** and **`in_public_package`:** files of Python that code loads by a name that it puts together, such as `import_module(f"plugins.{name}")`, and modules that others can import from a [public package](unimported-exports.md#is-it-a-public-package).
  - What only these files load.
- **`unreached_importers`** counts the files that import it. All of them are unreached too, so a group that only imports itself is listed in full. Start with the files where it is 0: when they go, the others usually go too.
- **`named_in`** is the first place, as `file:line`, that names the file but doesn't show that something loads it: a comment, a document such as a README, a command that only reads it, or another unreached file. Null: nothing names it.

Rows come in this order, before the uncertain ones: files that nothing names and nothing imports, files that only unreached files import, files that something names. The biggest file is first in each group.

If the list is cut at `row_limit`, a message names the total. When more than half of the rows are in one folder and most files there are listed, a message names the folder, unless you asked for one with `path_prefix`: something probably loads these files by their place. Other messages say that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install, or when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files, or a sparse checkout lacks code files. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

```bash
codemap query --recipe unreached-files
codemap query --recipe unreached-files --params path_prefix=apps/web/,row_limit=-1
```

In Python, `no` also takes a folder that is in use: one with a module that something imports, or a package with one that is in use. A file in any other folder may be a script, a config or a plugin that somebody loads by its path, so it is `possibly` used, and `why` is `package_without_start`.

## Where a chain starts

- Entry files: what frameworks and tools find by its place or name, and what `entryFiles` in the Codemap config names. The recipe `unimported-exports` describes the built-in places. Add your own, for example for migrations or plugins that a program reads from a folder: `"entryFiles": ["db/migrations/**"]`.
- Tests and everything in a test folder, so a helper there is never listed. A test counts like any other file: code that only its test imports is reached.
- Files that a `package.json` names in `exports`, `main`, `module` or `types`.
- `.vue`, `.svelte`, `.astro` and `.mdx` files, type declarations (`.d.ts`) and files in a folder `public`. They aren't listed themselves.
- `.ts` files that only declare something for everybody: `declare global`, `declare module "x"`, `declare const`, or types without an `import` or `export`. TypeScript reads them through `include`.

## Names in other files

Every text file of the project is searched for names of the files that no import reaches: scripts in a `package.json`, workflows, Dockerfiles, configs and strings in code. `scripts/release.mjs`, `./worker`, `dist/main.js` for `src/main.ts`, `@site/src/components/Card` and `` `./locales/${name}.ts` `` all lead to files. When several files have the name, it counts only if exactly one of them is in the same package. A path in a string of code counts if the code loads it, as in `new URL("./worker.ts", import.meta.url)`, `fork(…)`, `require.resolve(…)` or a call with `load` or `import` in its name. In a config, every path does. Any other string makes the file `possibly` used. A use counts wherever it is: files that `include` or `excludeDirNames` leave out of the index are searched too. Only files that Git ignores aren't, and in a project without Git the usual folders of packages and builds, such as `node_modules` and `dist`.

Code and commands that load files by a pattern or a folder count too:

- `import.meta.glob` and `globEager` of Vite, with one or several patterns, `!`, `base` and an alias such as `@/pages/**/*.tsx`, and `require.context` of webpack with its folder and expression: exactly the files that fit. With a variable in the pattern, all files below its fixed start count.
- `import()` and `require()` of a path with variables: `` `./locales/${language}/${part}.ts` `` or `"./parts/" + name`. Each variable is one name, so `` `./${name}` `` means every file directly in that folder, and the `index` file of each folder in it. Only `` `./${slug.join("/")}` `` means every file below it.
- `join` and `resolve` of a path that starts at `__dirname` or `import.meta.dirname` and has a folder and a variable: `join(__dirname, "setups", name, "setup.mjs")`, also over a `const` or an object of paths in the same file.
- Commands in a `package.json`, `project.json`, `deno.json`, YAML or TOML file, shell script, `Dockerfile`, `Makefile`, `Procfile` or `justfile`: `node jobs/nightly` runs `jobs/nightly/index.js`, `tsx jobs/*.ts` every file that fits. The same for `bun`, `deno`, `ts-node`, `nodemon`, `esbuild` and `tsup`. A pattern without a folder at the start, such as `**/*.ts`, counts for nothing. A linter or formatter runs nothing, so neither `eslint src/a.ts` nor `tsc --noEmit src/a.ts` counts, and of `nodemon --watch "src/**" src/main.ts` only the last word does.
- A command in a document that runs a file: `node scripts/seed.js` or `k6 run load/smoke.js` in a README.
- A file that a page of the documentation includes: `<<< @/snippets/a.ts` of VitePress, `{{#include a.ts}}` of mdBook, `--8<-- "a.ts"` of MkDocs, `literalinclude` of Sphinx, `include::a.ts[]` of AsciiDoc, `file=a.ts` at a code block, `import` in `.md` and `.mdx`, `component: ./Example.tsx` in the front matter, and the like.
- `handler` in the same files, with a path and the name of an export: `handler: src/jobs/clean.run` in `serverless.yml`.

- A name in an unreached file reaches nothing.
- A path right after `!` at the start of a quoted text, such as `"!./skip.ts"`, excludes the file, so it counts for nothing.
- A comment, also one after code, or a sentence in a document (`.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, ignore files, `CODEOWNERS`) loads nothing. The file stays in the list, with the place in `named_in`. Where it isn't certain that a text is a comment, it counts as a use. So does a comment that loads a file, such as `/** @type {import("./a").A} */`.
- Source maps, snapshots, `.tsbuildinfo` files and the saved lists of other tools (`*baseline*.json`, `*suppressions*.json`) are not searched, and no file of more than 1 MB.

## What it can't know

For files in these places, use `entryFiles`:

- A path or pattern that comes from a parameter, another file or the working folder, and a folder that a framework or a plugin reads by itself, such as the `dirs` of a Vite plugin.
- A folder of a framework that has another name than usual, because the settings of the framework say so: Codemap doesn't read them. For Nitro with `serverDir: "backend"`: `"entryFiles": ["backend/api/**", "backend/plugins/**"]`. More in [Files that something loads without an import](https://stainless-code.com/codemap/reference/config#files-that-something-loads-without-an-import).
- A folder or pattern that code reads and then loads: `readdir`, `glob`, `fast-glob`, `Bun.Glob`, `requireAll`, `requireDir`.
- Folders and patterns in settings: `entities` and `migrations` of an ORM, `entry` of a build tool, `dir` of `@fastify/autoload`.
- `import.meta.webpackContext`, and `jiti` or `tsImport` with a variable.
- A path of fixed parts, such as `join(__dirname, "jobs", "work.js")`, when several files in the package have that name.
- A command in code that names a folder, such as `spawn("node", ["jobs/nightly"])`, and a `handler` in code, such as an `sst.config.ts`.
- A folder in a command that runs somewhere else, such as `cd packages/api && node jobs/nightly`. With the name of a file, `node jobs/nightly/index.js`, it is known.
- A `handler` whose path starts in a folder that another key names, such as `CodeUri` in a template of AWS SAM.

Other limits:

- `files` and `include` of a tsconfig or a `package.json`, and the patterns of linters and test tools, say what is checked or published, not what is used. Patterns there don't count, but a file that is named does.
- A string that names a folder and means the `index` file in it, such as `@site/src/components/Home`. An import of the folder is known, also through an alias that codemap can't follow when the path has two slashes or more.
- A script that people start by hand is listed when only a comment or nothing names it.
- Names count only as they are written: not with spaces, in other capital letters, through a linked folder, or with an alias that fits two files.
- A file that shares its name with a used file can stay out of the list because a text means the other one.
- A package whose `exports` make every file public (`"./*"`) has no unreached files in there.

To keep one file and what it imports out of the list, write `// codemap-ignore-file unreached-files` into it.

## In a gate

With the scope `introduced`, a gate on this recipe fails when a pull request adds a file that nothing reaches, or removes the last use of one, and stays quiet about older ones.

```json
{ "recipe": "unreached-files", "scope": "introduced" }
```

## Tuning axes for project-local overrides

- **Size** — add `AND f.line_count >= 20` to leave out small files.
