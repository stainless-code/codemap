# codemap_go

Reads Go files: what they declare, call and import, and which files of the project that needs. Together with `codemap_names`, this is [level 2](../../../docs/plans/rust.md#levels-of-a-language).

```rust
if is_go(path) {
    let Extracted { failure, clone_tokens, markers } = extract(source, path, &mut rows, add_file, wants_clone_tokens, &packages);
}
```

`packages` answers what one file can't know: the name of a package (`import "example.com/go-store"` can bring the name `store`), and which files declare a name. Only `codemap_index` calls this crate, through [`languages.rs`](../codemap_index/src/languages.rs).

**On by default** since 31 December 2026. `"go": false` in the config leaves Go out. Copies of packages, which are Go files in a folder below `vendor`, are left out by the default `include` (`GO_INCLUDE` in `codemap_project`), also when Git tracks them: moby has 8,547 of them beside 2,402 files of its own.

## Who does what for level 2

- **`codemap_modules/src/go.rs`** knows the folder of a package: `go.mod`, `go.work`, `replace`, the longest name of a module wins. Nobody runs `go`, and nothing is downloaded.
- **`codemap_index/src/go.rs`** knows which files declare a name, and which unchanged files have to be read again after an edit.
- **This crate** writes one row in `imports` for each file whose names the file uses, and rows in `dependencies`: `package` for files of one package that use each other's names, because nobody writes an import for them. `values.rs` writes the way to the object of a call.
- **`codemap_names`** walks that way to a type and its method (`calls/go.rs`), and finds who implements an interface (`implementers.rs`).
- **`codemap_impact/src/go_types.rs`** goes from a method to those of the interfaces that its type fits. Their callers count as "may run another".

**When nobody knows the type of the object, a call has no target.** It never gets one because the name fits. `impact` lists it as possible. What stays open: methods of an interface without a name (`x.(interface{ Close() error })`), what a generic function of another package gives (`slices.MaxFunc`), and types that embed one of another project, whose methods can't be known.

**A function for each system,** `open` in `open_unix.go` and `open_windows.go`: a call leads to the first by path. `impact` and the list of functions without a caller treat all of them as one.

**`//go:embed`** is a row in `dynamic_imports` with a pattern, like `import.meta.glob`: the file uses all files that fit, and `affected` and `impact` know it.

**A method that only a text names,** `{{.Title}}` in a template or `MethodByName("Title")`: `impact` reads the texts of the project when somebody asks, and lists the lines as uses on an object that nobody knows.

**Functions that no call in Go runs:** `//export` and `//go:wasmexport`, the target of `//go:linkname`, what assembly names, what `Lookup` asks a plugin for, and a `package main` without `main`, which is a plugin for somebody else. codemap reads these lines when somebody asks. The list and `impact` then say `possibly` or `unknown`, and which line it is. `init`, `main`, `TestMain`, benchmarks and the like are in no list, and `impact` says that they run by themselves.

**A symbolic link** brings a file or a folder into another package, and codemap doesn't follow links. So functions behind one, and those beside a linked file, are `possibly` in use for the list and for `impact` (`behind_link`). `git` names the links, so new ones count once it tracks them.

**A method that Go or a package calls** through an interface of its own, such as `String` or `ServeHTTP`: `go_interface_methods.sql` in `codemap_impact` has the names, and `impact` says so.

## What a row means in Go

- **Symbols:** `function`, `method` with its type as `parent_name`, `struct`, `interface`, `type`, `const`, `var`, and `property` for a field. A function in a variable, `var run = func() {}`, is a function.
- **`is_exported`** is a name with a capital letter. `exports` has those of the package, not methods and fields.
- **Imports** have the path as it is written. `import _ "x"` is a `side-effect`. `import_specifiers` has one row for each name that the file uses of a package: `Get` for `http.Get`. With `import . "x"`, the names have no package in front. If `x` belongs to the project, they have such rows and links too, unless the own package declares the name.
- **References** are the names of the package and of others. Variables of a function are its own business and left out. A member that nobody calls there has its `receiver_type`, too: `h.list` in `handle("/", h.list)` is a use of the method.
- **Calls** have the name as it is written, `s.pool.Get`. `receiver_type` has the way to the object, as far as the file says it: `store.New()#0.pool`, or `:*store.Pool` for a known type. What has no name outside of the function, such as the `struct` of a test table, is taken apart here. `string(x)` makes a value of another type and is no call.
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

`judge/compare.ts` compares declarations, parameters, imports and calls with what Go's own parser says about a project, and once more with one mistake in each file.

### Links, compared with the type checker

```bash
cd scripts/known-answers/go/judge && go build -o /tmp/judge .
/tmp/judge <project> <project> darwin,linux,windows,freebsd | sort -u > facts.jsonl
bun rust/crates/codemap_go/judge/links.ts rust/target/fast/codemap <project> facts.jsonl
```

Set `GOPATH`, `GOCACHE` and `GOFLAGS=-mod=mod` to folders of your own before: the judge loads the modules of the project. It doesn't run its code. For a project with several `go.mod`, run it once for each and put the lines together. With a `go.work`, give it `work` as the last argument, and one system at a time.

- **An own function** is one that stands in a file which the judge has loaded: functions, methods, and methods of interfaces with a name. Calls of functions in variables only count if codemap links them to a wrong place.
- **Left out:** files that no build loads (other systems, tags and modules than those asked for), and calls of an own method in a line where the same name is called twice and one of them is linked.
- **A call through an interface** has the interface's method as its target, for both. Which type it runs isn't compared, but who fits the interface is.

31 December 2026, with the systems above, and the build tags of each project:

|                    | Calls of own functions |  Right | Links that are wrong | Types that fit an interface |
| ------------------ | ---------------------: | -----: | -------------------: | --------------------------: |
| fsnotify           |                    707 | 99.9 % |                    0 |                      4 of 4 |
| gin                |                  3,818 | 98.9 % |                    0 |           87 of 89, 2 wrong |
| fzf                |                  3,875 | 99.9 % |                    0 |                      9 of 9 |
| etcd               |                 27,870 | 99.6 % |                    0 |                  618 of 622 |
| opentelemetry-go   |                125,895 | 99.9 % |                    2 |                  541 of 544 |
| cli (never seen)   |                 33,184 | 99.9 % |                    0 |                  491 of 522 |
| caddy (never seen) |                 10,838 | 99.7 % |                    0 |                  668 of 672 |
| ginkgo             |                 24,518 | 99.9 % |                    0 |                    42 of 43 |
| lib/pq             |                  1,541 | 99.4 % |                    0 |                      9 of 9 |

In ginkgo, 429 of 471 test files have a dot import. Before codemap followed those, it had 46 % of the calls there.

The two wrong ones in gin are a type and an interface that exclude each other by a build tag. The two wrong links in OpenTelemetry lead to a variable that holds a function and has one version for each system. They lead to the first by path, as calls of functions do. In OpenTelemetry, the judge sees each of its modules alone, so types that fit an interface of another module aren't in the table.

## How far it is

By [the bar for a language](../../../docs/plans/rust.md#when-a-language-is-done), 31 December 2026.

|     | What it asks for                       | Holds        | Measured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | No wrong answer is stated as certain   | Nearly       | 2 wrong links in 232,000 calls, both to the version for another system. Build tags aren't read: with a function in two files that exclude each other, `impact` counts the callers of both, and says so. Links between files say it too, if one of them is for one system or has a build tag                                                                                                                                                                                                                  |
| 2   | Known answers by another judge hold    | Nearly       | 104 of 126 exactly. The others: see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 3   | An outside check, `impact` 98 %        | Yes          | 8,985 of 9,012 calls right (99.7 %) and none made up, 961 of 961 uses found, in lib/pq, validator, sqlboiler and client_golang. Its second round, in ginkgo, gopass, quic-go and dex with edits, found no made-up caller and none missing without a word. What both rounds found is corrected: `//go:embed`, names in templates, and dot imports. The third round, in ginkgo again and in 14 more projects, has 23,832 of 23,849 calls right in ginkgo and no wrong target among 92,845 calls in 12 projects |
|     | `affected` misses no test silently     | Yes          | The files that known answers miss have no test: benchmarks, helpers, or only a `TestMain`. In ginkgo, no package with tests is missing for any of 151 files. It names more than Go connects: a file with a build tag of its own counts with its imports                                                                                                                                                                                                                                                      |
|     | Lists of unused code 95 % right        | **To check** | The outside judge read each `no` row: 436 of 436 right in 13 projects, but 2 of 17 in wazero, whose functions C, WebAssembly and assembly call. With those known, 2 rows are left there, both right. By the judge above, 15 of 15 are right in nine projects. Where a call without a link has the same name, the list says `possibly`. `unimported-exports` and `unreached-files` leave Go out, and methods that nobody calls are in no list                                                                 |
| 4   | An update gives what a new index gives | Yes          | About 940 random steps in a small workspace, cobra, gin and hugo, and 36 edits by the outside judge. The two that failed are corrected                                                                                                                                                                                                                                                                                                                                                                       |
| 5   | What people do most, works first       | Yes          | The most frequent cases are tests of the program: `apps/codemap/tests/go_links.rs`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 6   | It costs nothing where it isn't used   | Yes          | See below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 7   | Each answer says its level             | Yes          | The lists without Go say that they leave it out                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

**The other 22 known answers,** one by one. Build tags cause every wrong one.

| Question                                                   | Differs because                                                                                                    |              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------ |
| gin: callers of `Default`                                  | One calls the version for another build tag. The answer says that it counts all versions                           | wrong        |
| gin: callers of `validate`                                 | The same                                                                                                           | wrong        |
| gin: who implements `Binding`                              | One type that a build tag excludes, and one interface that has `Binding` in it. The answer says that builds differ | wrong        |
| fzf: users of `proxy_unix.go`                              | Two files for Windows, which has its own version. The answer says that builds differ                               | wrong        |
| fzf: unused functions                                      | Two that only Windows has no use for. The versions for all systems count as one                                    | missing      |
| gin: callers of `RouterGroup.PUT`                          | One is listed as possible, not as certain. One more calls an interface, and is marked                              | less certain |
| fzf: callers of `Chunk.IsFull`                             | One is listed as possible, not as certain                                                                          | less certain |
| gin: tests that `msgpack.go` reaches                       | The three files have only benchmarks, which `go test` doesn't run                                                  | no test      |
| gin: tests that `protobuf.go` reaches                      | The same                                                                                                           | no test      |
| etcd: tests that `leasing/txn.go` reaches                  | The file has only a `TestMain`                                                                                     | no test      |
| etcd: tests that `resolver.go` reaches                     | The same                                                                                                           | no test      |
| OpenTelemetry: tests that `observ/doc.go` reaches          | The file has only a helper                                                                                         | no test      |
| fsnotify: tests that `debug_freebsd.go` reaches            | One file has only helpers. One more is a test for Solaris, which the judge didn't load                             | better       |
| fsnotify: callers of `Watcher.Add`                         | One more, for Solaris                                                                                              | better       |
| fsnotify: callers of `shared.close`                        | One more, for Solaris                                                                                              | better       |
| fsnotify: who implements `backend`                         | Two more, for Solaris and for systems without one                                                                  | better       |
| fsnotify: users of `fsnotify.go`                           | The files of these two                                                                                             | better       |
| gin: callers of `XML.WriteContentType`                     | One more calls an interface, and is marked as "may run another"                                                    | better       |
| fzf: callers of `LightWindow.CPrint`                       | 15 more, the same                                                                                                  | better       |
| etcd: callers of `EtcdServer.Leader`                       | 6 more, the same                                                                                                   | better       |
| etcd: who implements `ServerPeer`                          | One more is an interface that has `ServerPeer` in it                                                               | better       |
| OpenTelemetry: who implements `Float64UpDownCounterOption` | Two more in a module that the judge didn't load, and one interface that has it in it                               | better       |

### What it costs

In billions of instructions, because the machine was busy, and the peak of memory. One billion is about 0.1 s.

|                     | etcd (1,295 files) | cli (1,445) | Prometheus (1,631) | opentelemetry-go (1,688) |
| ------------------- | -----------------: | ----------: | -----------------: | -----------------------: |
| New index           |        26 / 131 MB | 33 / 149 MB |        46 / 279 MB |              86 / 556 MB |
| Nothing has changed |         0.5 / 9 MB |  0.7 / 9 MB |         0.5 / 9 MB |               0.6 / 9 MB |
| A comment more      |        2.2 / 43 MB | 1.1 / 22 MB |        1.3 / 27 MB |               11 / 72 MB |
| A function more     |        2.7 / 41 MB | 1.3 / 24 MB |        6.6 / 46 MB |               12 / 78 MB |
| Size of the index   |              54 MB |       73 MB |             106 MB |                   237 MB |

**In a project without Go** (codemap itself, 691 files), the setting makes no difference: 2.7 billion and 34 MB for a new index, 0.4 billion and 9 MB if nothing has changed. **In a project that has Go beside other code,** the setting makes the index larger: etcd without it has 1 MB and takes 1.6 billion.

An edit in opentelemetry-go costs more because 22,000 pairs of a type and an interface are compared again: its generated types fit many.
