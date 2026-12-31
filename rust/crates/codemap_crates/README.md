# codemap_crates

Where a path of Rust leads: which file and which item `crate::lines::locate` means in a certain place, and which members a type has. This is what [level 2](../../../docs/plans/rust.md#levels-of-a-language) of Rust stands on.

```rust
let crates = Crates::load(&db, root, &manifests)?;          // the rows of all files are in the index
crates.find("src/a.rs", scope, "lines::locate");            // the item, the module, or why there is none
crates.members(store, "new");                               // from all `impl` blocks and traits
crates.file_of("src/a.rs", "codemap_db::Rows");             // for `imports.resolved_path`
```

`codemap_modules` asks it for the file of an import, `codemap_names` for each name and each call. **No Cargo and no compiler runs,** and no code of the project.

## How it finds the way

1. **Packages** come from all `Cargo.toml` (`packages.rs`): `[lib]` and the other targets with their paths, dependencies with `path`, `package`, `workspace = true` and `[patch]`. Features aren't read.
2. **Modules** come from the `mod` lines in the index (`tree.rs`), beginning at each file that Cargo makes a crate of. A file can be a module of several crates. A file that no line names, because a macro writes it, gets the module of its place.
3. **Names** are looked up one after the other, as the compiler does (`lib.rs`): what a function declares or takes with `use`, then its module, then `use …::*`, then the packages.

**A `use` leads to the file that declares the name,** also through `pub use` and renames. In most crates everybody takes everything from `lib.rs`, so the file in the path would say nothing.

**Members** have the order of the compiler (`members.rs`): those of the type, then those in its `impl Trait for Type`, then those that the trait writes for all, with the traits above it.

## What is certain and what isn't

- **Two items with one name in one file** are for two systems, under `#[cfg(…)]`. The first one stands for both.
- **Two items in two files,** as in `#[cfg(unix)] use a::Lock; #[cfg(windows)] use b::Lock;`: nobody knows which one a call means, so it stays possible.
- **A name that a module should have, and hasn't,** may come from a macro, `table! { users { … } }`. The import leads to that file, but the name stays open.
- **Not followed yet:** the object of a method, `store.find()`, needs the written types. `T::new()` of a type parameter, `Default::default()`, `Deref` and associated types stay possible.

## Checks

```bash
cargo test -p codemap_crates
bun crates/codemap_crates/judge/describe.ts <folder> "$(rustc --print sysroot)" > <folder>/rust-project.json
(cd <folder> && rust-analyzer scip . --output project.scip)
bun crates/codemap_crates/judge/compare.ts target/fast/codemap <folder> <folder>/project.scip
```

`compare.ts` takes each name and each call of a project and compares its target with that of rust-analyzer. rust-analyzer sees one system and no macros of other packages, so what only codemap has is counted, and not judged.
