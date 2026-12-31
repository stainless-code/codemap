---
anchor: global
category: Usage & boundaries
identity:
  - file_path
  - name
params:
  - name: in_file
    type: string
    required: false
    description: Only the exports of this file, or of the files of this folder.
  - name: include_test_only
    type: boolean
    required: false
    default: false
    description: When true, take the word away too where only tests import the name. Those tests don't compile afterwards.
actions:
  - type: remove-export-keyword
    auto_fixable: false
    description: Take the word `export` away. The code stays.
    command: codemap apply remove-export-keyword --params in_file={{in_file}},include_test_only={{include_test_only}} --dry-run --force
---

Takes the word `export` away from what nobody imports.

The code stays, only the keyword goes. Then your editor, your compiler and `unimported-exports` tell apart what a file offers and what it only uses itself.

```bash
codemap apply remove-export-keyword --dry-run --force
codemap apply remove-export-keyword --params in_file=src/lib --dry-run --force
codemap apply remove-export-keyword --params in_file=src/lib --yes --force
```

It knows from `unimported-exports` who imports what, also through barrels, `import * as x`, `import()` and types. Look at the messages of that recipe first: when imports can't be followed to their source, for example before an install, its list is too long, and so is this one.

## What it changes

- **`export` in front of a declaration:** functions, classes, constants, types, interfaces and enums.
- **One name in `export { a, b }`.** The last one leaves `export {}`.
- **A file that loses its last export and has no import** gets `export {}` at its end. Without it, its names would be there for all files.

## What it leaves alone

`apply` lists each of these with file, line and reason:

- What the package offers, or a file that a `package.json` names.
- Files that a tool or a framework loads. See "Entry files" on the page of `unimported-exports`, and the `entryFiles` setting.
- What only tests import, unless `include_test_only=true` asks for it.
- **A type that another export needs in its own type.** Another file can use the type without its name, and then a declaration file has to name it. This goes through types in between that aren't exported.
- A name that is declared more than once, such as an interface and a constant, or a function with overloads.
- One of several names behind the same `export`, as in `export const a = 1, b = 2`, when another one stays.
- What something may use in a way that codemap can't follow: everything that `unimported-exports` calls `possibly` or `unknown`, for example the names in a file that nobody imports.
- A module that another file adds to, with `declare module "./a"`.
- What nothing uses at all, when the tsconfig has `noUnusedLocals`: without `export`, that is an error. Delete it instead.
- Files with a syntax error, and files of declarations (`.d.ts`).

Default exports and re-exports from another file aren't looked at.

One run can make the next one find more: a type that only a removed export needed. `--until-empty` goes on until nothing is left.

`auto_fixable: false` — look with `--dry-run` before `--yes --force`.
