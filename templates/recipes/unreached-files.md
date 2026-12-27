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
actions:
  - type: review-uses
    auto_fixable: false
    description: "No entry file leads to this file, over imports or over a path in a script, config or string. `unreached_importers`: how many other files of this kind import it; they belong together. `named_in`: a comment, a document or another unreached file that names it. Before deleting it, ask whether somebody runs it by hand and whether something finds it by its folder; name such files in `entryFiles` of the Codemap config."
---

Unused files, as far as the project shows: code files that no entry file reaches, with their size and what still names them.

A file is reached when a chain of imports or names leads to it from a file that something loads without an import. The list says what was found, not what to delete.

## Reading the results

- **`file_path`** and **`line_count`** say which file, and how much code it holds.
- **`unreached_importers`** counts the files that import it. All of them are unreached too, so a group that only imports itself is listed in full. Start with the files where it is 0: when they go, the others usually go too.
- **`named_in`** is the first place, as `file:line`, that names the file but doesn't show that something loads it: a comment, a document such as a README, or another unreached file. Null: nothing names it.

Rows come in this order: files that nothing names and nothing imports, files that only unreached files import, files that something names. The biggest file is first in each group.

If the list is cut at `row_limit`, a message names the total. When more than half of the rows are in one folder and most files there are listed, a message names the folder, unless you asked for one with `path_prefix`: something probably loads these files by their place. Other messages say that the list is unsafe when imports of the project's own packages, or through an alias such as `$lib/…`, `~/…` or `@/…`, can't be followed to their source, for example before an install, or when `include` in the Codemap config leaves out `.vue`, `.svelte`, `.astro` or `.mdx` files, or a sparse checkout lacks code files. The command line prints messages to stderr, MCP adds a block `@codemap/warning`, HTTP the header `X-Codemap-Warning`, and a gate has them in `warnings`.

```bash
codemap query --recipe unreached-files
codemap query --recipe unreached-files --params path_prefix=apps/web/,row_limit=-1
```

## Where a chain starts

- Entry files: what frameworks and tools find by its place or name, and what `entryFiles` in the Codemap config names. The recipe `unimported-exports` describes the built-in places. Add your own, for example for migrations or plugins that a program reads from a folder: `"entryFiles": ["db/migrations/**"]`.
- Tests and everything in a test folder, so a helper there is never listed. A test counts like any other file: code that only its test imports is reached.
- Files that a `package.json` names in `exports`, `main`, `module` or `types`.
- `.vue`, `.svelte`, `.astro` and `.mdx` files, type declarations (`.d.ts`) and files in a folder `public`. They aren't listed themselves.

## Names in other files

Every text file of the project is searched for names of the files that no import reaches: scripts in a `package.json`, workflows, Dockerfiles, configs and strings in code. `scripts/release.mjs`, `./worker`, `dist/main.js` for `src/main.ts`, `@site/src/components/Card` and `` `./locales/${name}.ts` `` all lead to files. When several files have the name, it counts only if exactly one of them is in the same package. A use counts wherever it is: files that `include` or `excludeDirNames` leave out of the index are searched too. Only files that Git ignores aren't, and in a project without Git the usual folders of packages and builds, such as `node_modules` and `dist`.

- A name in an unreached file reaches nothing.
- A comment, also one after code, or a document (`.md`, `.mdx`, `.txt`, `.rst`, ignore files, `CODEOWNERS`) loads nothing. The file stays in the list, with the place in `named_in`. Where it isn't certain that a text is a comment, it counts as a use. So does a comment that loads a file, such as `/** @type {import("./a").A} */`.
- Source maps, snapshots, `.tsbuildinfo` files and the saved lists of other tools (`*baseline*.json`, `*suppressions*.json`) are not searched, and no file of more than 1 MB.

## What it can't know

- A path that code puts together, such as `join("setups", name, "setup.mjs")`, or a folder that a program reads: name the files in `entryFiles`.
- A string that names a folder and means the `index` file in it, such as `@site/src/components/Home`. An import of the folder is known.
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
