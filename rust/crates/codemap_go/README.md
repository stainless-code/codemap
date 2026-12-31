# codemap_go

Reads Go files: what they declare, call and import. This is [level 1](../../../docs/plans/rust.md#levels-of-a-language). Where an import leads and what a name means in other files comes with level 2.

```rust
if is_go(path) {
    let Extracted { failure, clone_tokens, markers } = extract(source, path, &mut rows, wants_clone_tokens, &packages);
}
```

`packages` answers the one question about the rest of the project that decides what a row says: which name a package has, because `import "example.com/go-store"` can bring the name `store`. Only `codemap_index` calls this crate, through [`languages.rs`](../codemap_index/src/languages.rs).

**A preview.** Go files are only read with `"go": true` in the config. The setting isn't documented until version 1, so a project without it keeps its index as it is.

**Until level 2,** nobody follows the imports and names of these files. `impact`, `affected` and the recipes about imports say so, and the lists of unused things leave Go out.

## What a row means in Go

- **Symbols:** `function`, `method` with its type as `parent_name`, `struct`, `interface`, `type`, `const`, `var`, and `property` for a field. A function in a variable, `var run = func() {}`, is a function.
- **`is_exported`** is a name with a capital letter. `exports` has those of the package, not methods and fields.
- **Imports** have the path as it is written. `import _ "x"` is a `side-effect`. `import_specifiers` has one row for each name that the file uses of a package: `Get` for `http.Get`.
- **References** are the names of the package and of others. Variables of a function are its own business and left out.
- **Calls** have the name as it is written, `s.pool.Get`. `receiver_type` has the way to the object, as far as the file says it, such as `store.New()#0.pool`: linking needs it to find the method. `string(x)` makes a value of another type and is no call.
- **Tests:** what `go test` runs: `TestAdd`, but not `Testify`, benchmarks, fuzz tests, examples, and the parts that they start with `t.Run("name", …)`. `t.Skip()` counts as skipped, below an `if` as conditional.
- **What the file does when it runs:** `runtime_markers` has `main`, `throw` for `panic(…)`, `console` for `fmt.Println` and the like, `process-env` for `os.Getenv("HOME")`, and `debugger` for `runtime.Breakpoint()`.
- **Notes** such as `TODO:` and `FIXME(anna):` count only in comments.
- **Complexity** has the numbers of [gocyclo](https://github.com/fzipp/gocyclo) and [gocognit](https://github.com/uudashr/gocognit).
- **Copied code:** names, words and values are tokens. Brackets and commas are in the list, but don't count towards `minTokens`.

## The parser

[`gosyn`](https://github.com/chikaku/gosyn) 0.3.0, pure Rust, MIT. A probe on 31 December 2026 compared it with tree-sitter-go 0.25. The judge was `go/ast` of Go 1.27.5, on its own source and the tests of its compiler, which have every feature of the language: 11,507 files, 100 MB, 401,055 declarations.

|                                          |     gosyn | tree-sitter |
| ---------------------------------------- | --------: | ----------: |
| Valid files that it doesn't read         |    **16** |          57 |
| Declarations missing, in valid files     |       343 |     **123** |
| Declarations made up, in valid files     |     **0** |           8 |
| Declarations lost in 1,622 damaged files | 76 % (\*) |   **6.5 %** |
| Time, one thread                         | **3.0 s** |      19.7 s |
| Needs a C compiler for each platform     |    **no** |         yes |

The 16 files are tests of the compiler with code that nobody writes.

(\*) It stops at the first mistake. So `parse.rs` reads a broken file again without the declaration or the lines that are wrong. The file gets a row in `parse_errors`, and every answer that names files with syntax errors names it.

**What else this crate does around it:**

- **Places:** the parser counts characters and only knows where an expression starts. `parse.rs` and `ends.rs` make bytes and ends of that.
- **Mistakes that it accepts,** such as `foo bar := 1` in one line, are found in `walk.rs`.
- **Deep nesting:** it gives up after 64 brackets, but a chain of a hundred thousand `else if` would fill the stack and end the process. `depth.rs` reserves enough before a file is read. What would take more than 1 GB isn't read.

**One person maintains it.** The version is pinned, and no other crate sees its types.

## Checks

```bash
cargo test -p codemap_go
bun crates/codemap_go/judge/compare.ts target/fast/codemap <folder>…   # needs go
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/go
```

`judge/` compares declarations, parameters, imports and calls with what Go's own parser says about a project, and once more with one mistake in each file.
