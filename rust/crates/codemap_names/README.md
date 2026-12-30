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
- **`reach.rs`** finds the files that take one of the changed names, also through barrels, where they can have another one. An export that nobody names can come and go without a look at the files that import from there: in cal.com that saves 0.6 s after an edit of the file with the most imports.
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

## Bugs in the TypeScript version

Copied, so that both give the same rows. To be fixed there first.

1. **A block has no scope, so its names count in the whole function.** The answer is wrong and looks certain.

   ```ts
   function save() {}
   function outer(flag: boolean) {
     save(); // leads to the `const` below
     if (flag) {
       const save = () => 2;
       save();
     }
   }
   ```

2. **`import console = require("./a")` counts as the global `console`,** because such an import has no specifier. The same goes for `process`, `module` and every other name in `GLOBALS`.

3. **A parameter that hides `import * as`** gives `unresolved`. Any other parameter gives no answer at all, which means unknown.

   ```ts
   import * as api from "./a";
   function run(api: any) {
     api.load();
   }
   ```

4. **The type of an overloaded method depends on who asks first.** The type is remembered by symbol, but two classes with one name and an interface see different overloads. Found by reading; no project has it.
