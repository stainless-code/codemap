# codemap_rust

Reads Rust files: what they declare, call and import. This is [level 1](../../../docs/plans/rust.md#levels-of-a-language). Which file a `use` leads to and what a name means in other files comes with level 2.

```rust
if is_rust(path) {
    let Extracted { failure, clone_tokens, markers } = extract(source, &mut rows, place, wants_clone_tokens);
}
```

Only `codemap_index` calls this crate, through [`languages.rs`](../codemap_index/src/languages.rs).

**A preview.** Rust files are only read with `"rust": true` in the config. The setting isn't documented until version 1, so a project without it keeps its index as it is.

**Until level 2,** nobody follows the imports and names of these files. `impact`, `affected` and the recipes about imports say so, and the lists of unused things leave Rust out.

**No code of a project runs,** and neither do Cargo, the compiler or a macro.

## What a row means in Rust

- **Symbols:** `function`, `method`, `struct`, `enum`, `union`, `trait`, `type`, `const`, `static`, `macro`, `module` for `mod name { … }`, `property` for a field and `variant`. `parent_name` is the type, or the function around it. A symbol starts at its first attribute, not at its doc comment.
- **`is_exported`** is `pub`. A variant and what a trait declares have it from their type. `exports` has the names at the top of the file, those with `pub(crate)` or `pub(super)` as `internal`, and each `pub use` with its source.
- **The same function twice,** under `#[cfg(unix)]` and `#[cfg(windows)]`, is two symbols, whatever system codemap runs on.
- **Imports** have one row for each name: `use a::{self, b::C as D}` is `a` and `a::b::C`. A path that names a module without a `use`, `lines::locate(…)`, has one too, with no name. In `mod tests { … }`, `super::x` is written as `self::x`, the way the file would say it at its top.
- **`mod lines;`** is a row with the kind `mod`. It makes a file part of the crate and says nothing about who uses it.
- **References** are the names of the module and of others. In `lines::locate`, `lines` is a qualifier. Variables and type parameters of a function are its own business and left out.
- **Calls** have the name as it is written: `lines::locate`, `Store::new`, `self.core.find`, `println!`. `Some(…)`, `Ok(…)` and `Err(…)` make a value and are left out. `find-call-sites` finds a function by its last name, too.
- **`type_heritage`** has `trait A: B` as `extends` and `impl Trait for Type` as `implements`, also if the type is in another file. `impl<T> Trait for T` is about any type and has no row.
- **Tests** are functions with `#[test]`, `#[tokio::test]`, `#[rstest]` or another attribute that ends in `test`, and `#[bench]`. `#[ignore]` counts as skipped.
- **Attributes** are in `decorators`, with each name in `#[derive(…)]` on its own. A path in a text, `#[serde(with = "times::seconds")]`, is a reference.
- **What the file does when it runs:** `runtime_markers` has `main`, `throw` for `panic!`, `todo!`, `unimplemented!` and `unreachable!`, `console` for `println!` and the like, and `process-env` for `env::var("HOME")` and `env!("HOME")`.
- **Complexity** follows the rules for JavaScript. Each arm of a `match` but `_` is one way through, `?` is none.
- **Copied code:** names, words and values are tokens. Brackets and commas are in the list, but don't count towards `minTokens`.

## Macros

Only a macro knows what becomes of the code in its brackets. Codemap doesn't run it, and reads the brackets in this order until one fits:

1. **As items:** `cfg_rt! { mod task; pub fn run() {} }` declares what it says.
2. **As values or statements:** `assert_eq!(save(), 1)` and `vec![load(); 3]` call what they say.
3. **As single names:** in `select! { x = read() => done(x) }`, every path is a reference, and one with brackets behind it is a call.

In a macro of the project, `macro_rules! name { … }`, the names of its body are references and calls of the macro itself. `$name` and what a macro puts together from parts stay unknown.

## The parser

[`ra_ap_syntax`](https://github.com/rust-lang/rust-analyzer) 0.0.374, the parser of rust-analyzer, pure Rust, MIT or Apache 2.0. A probe on 31 December 2026 compared it with `syn` 3.0.14 and tree-sitter-rust, on ripgrep, tokio, crates.io, this repository and the standard library.

|                                         | `ra_ap_syntax` | `syn` | tree-sitter |
| --------------------------------------- | -------------: | ----: | ----------: |
| Functions lost in 927 damaged files     |      **5.5 %** |  76 % |   **4.9 %** |
| Time for the standard library, 1 thread |      **6.3 s** | 6.6 s |      17.7 s |
| Size that it adds to the program        |    **0.33 MB** |  0.65 |        1.22 |
| Needs a C compiler for each platform    |         **no** |    no |         yes |

It read all 2,208 files of the projects that are valid without calling one broken.

- **New versions come every week and promise nothing,** so the version is pinned, and no other crate sees its types.
- **Deep nesting:** the parser, the walk and the end of a tree call themselves for each level. `depth.rs` reserves enough stack before a file is read. What would take more than 1 GB isn't read, and gets a row in `parse_errors`.
- **`parse.rs` puts the tree together itself.** `SourceFile::parse` leaves the end of each tree to a thread with a small stack, which deep code fills, and then the process ends.

## Checks

```bash
cargo test -p codemap_rust
bun crates/codemap_rust/judge/compare.ts target/fast/codemap <folder>…
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/rust
```

`judge/` compares what codemap reads in whole projects with what `syn` reads, and once more with one mistake in each file. `syn` shares no code with rust-analyzer. On 31 December 2026:

|                                          | ripgrep |  tokio | crates.io | codemap |
| ---------------------------------------- | ------: | -----: | --------: | ------: |
| Things read (\*)                         |  33,727 | 94,635 |    60,026 | 125,526 |
| Missing                                  |       0 |      0 |         0 |       0 |
| Made up                                  |       0 |      0 |         0 |       0 |
| Names lost in the files with one mistake |   4.3 % | 11.2 % |    10.5 % |   8.6 % |
| Broken files that don't say so           |       0 |      0 |         0 |       0 |

(\*) Declarations with their lines, parameters, imports, calls, attributes, and which type implements which trait. Codemap also finds calls in macros that hold neither items nor values, such as `select! { … }`. `syn` can't check those.

**What it costs:** a new index of tokio, 824 files, takes 1.3 s of processor time and 170 MB of memory. Without the setting, nothing.
