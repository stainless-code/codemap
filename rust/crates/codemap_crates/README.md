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

**`dependencies`** (written by `codemap_names`) has the files of all names that a file uses, whoever hands them on. A `mod` line and a `use` of a whole module are no edge of their own. A type leads to each file with an `impl` for it, as `package`: whoever has the type has its methods, and no import says so.

**Members** have the order of the compiler (`members.rs`): those of the type, then those in its `impl Trait for Type`, then those that the trait writes for all, with the traits above it.

**The object of a method** (`codemap_names/src/rust/values.rs`): `codemap_rust` writes down what the code itself says about it, `[{"type":"Self"},".repo"]` for `self.repo.save()`, in the columns and the format that all languages share. The walk goes from there over fields, results, aliases, `Deref`, type parameters and the few types that everybody has: `Vec`, a map, `Option`, `Result`, `Mutex`, `RefCell`. A method of an own trait counts where the file has brought the trait, if the type has none of that name.

## What is certain and what isn't

- **Two items with one name in one file** are for two systems, under `#[cfg(…)]`. A call leads to the first one, and `impact` treats them as one function.
- **A trait as the type,** `dyn Matcher` or `T: Matcher`: the call leads to the method in the trait. Who implements it is found from there.
- **A method that the type doesn't have,** `store.clone()`, comes from a derive or another package, unless a trait of the project has the name.
- **Two items in two files,** as in `#[cfg(unix)] use a::Lock; #[cfg(windows)] use b::Lock;`: nobody knows which one a call means, so it stays possible.
- **A name that a module should have, and hasn't,** may come from a macro, `table! { users { … } }`. The import leads to that file, but the name stays open.
- **Two `impl From<…>` for one type** both have `from`, so `Kind::from(x)` stays possible.
- **Not followed yet:** what a closure gets from a function of the project, `store.each(|row| row.add())`, what a macro such as `ready!(…)` gives, `T::new()` of a type parameter, and associated types. These calls stay possible.
- **An idea for later:** a list of `pub` functions that nobody calls. It has to know which crates others can install.

## Checks

```bash
cargo test -p codemap_crates
bun crates/codemap_crates/judge/describe.ts <folder> "$(rustc --print sysroot)" > <folder>/rust-project.json
(cd <folder> && rust-analyzer scip . --output project.scip)
bun crates/codemap_crates/judge/compare.ts target/fast/codemap <folder> <folder>/project.scip
```

`compare.ts` takes each name and each call of a project and compares its target with that of rust-analyzer. rust-analyzer sees one system and no macros of other packages, so what only codemap has is counted, and not judged. On 31 December 2026, with rust-analyzer 0.3.3170:

|                                    | ripgrep |  tokio | crates.io | codemap |  axum |   bat |
| ---------------------------------- | ------: | -----: | --------: | ------: | ----: | ----: |
| Calls that lead to the right item  |   5,150 | 10,190 |     5,692 |  12,508 | 2,046 | 1,085 |
| to another one                     |       3 |    262 |         0 |       1 |     1 |     1 |
| to none                            |      13 |    318 |         7 |       5 |   466 |     0 |
| Other names, right                 |  13,446 | 25,054 |    15,004 |  35,098 | 7,328 | 3,108 |
| to another item                    |       3 |    433 |        47 |       6 |    59 |     1 |
| to none                            |      47 |    575 |         9 |     690 |   531 |     0 |
| Methods on an object, right        |   7,247 |  8,005 |     6,199 |   8,168 | 1,495 |   257 |
| to another one                     |       5 |    163 |         6 |       1 |     0 |     0 |
| to none, so they are only possible |     379 |  1,705 |       134 |     414 |   208 |     7 |

- **"Another one" is nearly always the twin for another system.** tokio has most things twice in one file, and codemap takes the first. In 99 of its 163 methods, the judge mixes up `registration()` with the field `registration`. The rest are associated types, where rust-analyzer names the trait and codemap the `impl`.
- **`axum` and `bat` came last,** when nothing was changed any more, to see whether the rules hold elsewhere. In `axum`, a macro writes the functions `get` and `post`, `top_level_handler_fn!(get, GET)`. Codemap doesn't know what it writes, so their calls stay open. The import still leads to the file.
- **"To none"** in codemap's own code are mostly variants of enums that a macro writes. Of the methods, most are called on what a closure gets.

**Updates:** `bun rust/tasks/updates.ts small-rust <seed> <seconds>` makes random edits and compares each update with a new index: moved modules and `impl` blocks, other types, names that are passed on, another `Cargo.toml`. With the last version, 434 updates of a small project, 48 in ripgrep and 26 in `bat` gave the same rows. crates.io and this repository were edited 61 times shortly before.
