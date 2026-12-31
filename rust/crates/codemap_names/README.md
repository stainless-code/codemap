# codemap_names

Which name means what, and who calls whom: `bindings`, the bases in `type_heritage`, the targets in `calls`, and `call_sources`. It ports `bindings-engine.ts`, `heritage-resolver.ts`, `call-resolver.ts` and what those use from `src/application/`, for a new index and for updates.

```rust
codemap_names::rebuild(&transaction, &mut |file, source| packages.is_library(file, source))?;
```

## What it needs

One connection or transaction, with `foreign_keys` off as in `codemap_db::rebuild`. In the index:

- **All rows of the files:** `files`, `symbols`, `scopes`, `references`, `imports`, `import_specifiers`, `exports`, `dynamic_imports`, `test_suites`, `type_heritage`, `calls`. The parser writes `calls.caller_symbol_id`, not this crate.
- **Where imports lead:** `imports.resolved_path`, `exports.re_export_resolved_path`, `dynamic_imports.resolved_path`.
- **The base indexes,** `codemap_db::create_indexes`. The link indexes come afterwards.

It doesn't read `dependencies`, `module_cycles` or `re_export_chains`, so those can be written before or after.

The function answers whether an import that led to no file of the project belongs to a library. That takes `package.json` and `tsconfig.json`, so it belongs to the code that resolves imports: `createExternalImportCheck` in `resolution-coverage.ts`.

It also writes `declared_test_globals` to `meta`, which an update compares.

## How it works

`Index` holds what the files declare, import and export, with a number for each name and path. References and calls are read one by one and never held together.

### An update

```rust
let mut changes = Changes::new(db);
changes.come_or_go(path)?;               // each file that is new or gone
let kept = changes.replace(path, rows)?; // before its new rows are stored
let reach = changes.reach(&relinked)?;   // once all imports are resolved
let mut names = ChangedNames::load(db, reach)?;
names.bind()?;
names.resolve_heritage()?;
names.resolve_calls(&mut is_library)?;
```

- **`surface.rs`** compares what others see of a file before and after. A symbol that looks the same to them keeps its number.
- **`reach.rs`** finds the files that take one of the changed names, also through barrels, where they can have another one. A barrel that doesn't pass the name on counts for nothing. An export that nobody names can come and go without a look at the files that import from there: in cal.com that saves 0.6 s after an edit of the file with the most imports.
- **Calls can come to a name that no import has,** as `api.lib.data.run()` does if `api` holds all of `lib.ts`. `call_sources` has the files that each call asked, also when they had no answer. So whoever asked a file that has the name now, or no longer has it, is asked again. The table leaves out the files that somebody imports anyway. For them, the way counts: they take the name or the whole module, or they come through a file that does.
- **The `Index` of an update starts empty.** Whoever asks it for a file that isn't loaded gets a wrong answer and leaves a note. Then the missing files are loaded and all is asked again, until nothing is missing. If the change reaches more than a third of the files, it loads all at once.
- **Only rows that differ are written.**

`Exports::origin` walks every `export *` and remembers the answer. The TypeScript version first leaves out the branches that can't have the name. The result is the same: such a branch adds neither a declaration nor a dead end, and where it could (near the limit of 10 steps), that version walks all of them too.

A type in `symbols.value_type` that is nested more than 128 levels deep counts as unknown. The deepest one in the six projects has 10.

## Checks

```bash
cargo test -p codemap_names                       # tests/cases, the same as src/names-cases.test.ts
bun tasks/names/libraries.ts <index> <project> > libraries.jsonl
cargo run --profile fast -p names <expected.db> <out.db> libraries.jsonl
bun tasks/compare.ts <expected.db> <out.db>       # a whole project
bun tasks/names/shake.ts target/fast/names <index> <folder> <seed> <seconds>
```

- **A new case** is a file in `tests/cases` with only `"files"`, `"libraries": []`, `"tables": {}` and `"answers": []`. `just cases` fills in the rest.
- **Why a case holds rows:** they are what the parser and the resolver of the TypeScript version write. Once Rust does both, `"files"` is enough for the cases that have it. `rows-*` and some others hold rows that no parser writes.
- **`tests/clear.sql`** lists the tables and columns that this crate fills.
- **`shake.ts`** changes the rows of real indexes at random and compares both versions.

## Different from the published 0.18.1

**A type and a value with one name.** 0.18.1 links every use to the first of the two. Here the use decides, also through barrels:

```ts
export interface Both {}
export class Both {}

// `p` is the interface, and `new Both()` leads to the class.
function make(p: Both) {
  return new Both();
}
```

`src/` was corrected after the release (`d8451d085`), so no test of today sees a difference, and `tests/cases/own-type-and-value.json` holds it for both. A comparison with the npm package does: in nest it is `NodeRouter`, with 6 rows in `calls` and 13 in `bindings`.

## Different on purpose

Better than the TypeScript version. `rust/tasks/wanted.ts` has a rule for each, by the same name, so a comparison reports only what else differs. In the cases, `tests/better` holds what is better, `UPDATE_BETTER=1 cargo test -p codemap_names` writes it.

- **`import name = require("…")` is an import** like `import * as name`. There, such a name is unresolved, or the global if there is one with that name: `console`, `process`, `module`.
- **What hides `import * as name` isn't the module.** For `function run(api: Own) { api.load() }`, the call leads to the method of `Own`, and without a type its target is unknown. There, it is `unresolved`, as if the module had no `load`.
- **The type of an overloaded method doesn't depend on who asks first.** There, it is remembered by symbol, although two classes with one name and an interface see different overloads. Only in code that TypeScript refuses, so the comparison has no rule for it.
- **A name of the module comes before one in `declare global`.** There, `const prisma = …` beside `declare global { var prisma }` loses all its uses to the global one, also those in files that import it. The parser marks what is for everybody in `signature`: `global var prisma`.
- **`declare module "x" { … }` says what a module has.** There, a name from such an import leads nowhere, and so does a name of `./events` in `declare module "./events" { … }`. TypeScript reads the declarations that a tsconfig includes. Here a file sees those of the packages around it, and only those of the nearest one that has any: another package may declare the same module for itself. Of several, the one that fits the use best counts, then the first in the order of the paths. What a block has in common with a library, such as `interface Type` in `declare module "typescript"`, belongs to the library.
- **With `export = name`, what the namespace `name` has is exported,** also what it only passes on: `declare namespace rules { export type { Docs } }` in a hand-written `rules.d.ts`. There, `import type { Docs } from "./rules"` leads nowhere.
- **A name that a `helper.js` doesn't export is looked up in the `helper.d.ts` beside it,** as in `import { greet, type Greeting } from "./helper.js"`. There, `Greeting` leads nowhere.
- **`export * as name` can be followed.** With `export * as all from "./api"` in a barrel, `all.save()` in a file that imports `all` calls `save` of `./api`. There, the call leads nowhere.
