# codemap_structure

Reads languages by a table: which node of the tree is a function, a type, a call. That gives [level 1](../../../docs/plans/rust.md#levels-of-a-language), what is in a file. For Java it also writes down what level 2 needs: imports, names of types, what a type extends, and the way to the object of each call. `codemap_names` finds out what they mean.

```rust
if let Some(language) = Language::of(path) {
    let Extracted { failure, clone_tokens, markers } = extract(language, source, path, &mut rows, wants_clone_tokens);
}
```

Only `codemap_index`, through [`languages.rs`](../codemap_index/src/languages.rs), and `codemap_search` call this crate.

**A preview,** and only Java so far. These files are only read with `"moreLanguages": true` in the config. The setting isn't documented, so a project without it keeps its index as it is.

## What a row means

- **Symbols:** `class`, `interface` (also `@interface`), `enum`, `record`, `method` (also a constructor) and `property` for a field, a value of an enum or a part of a record. `parent_name` is what it stands in: the type, the value of an enum with methods of its own, or the function around a class without a name.
- **Overloads** are rows of their own.
- **`signature`** is the code up to the body, without annotations at the start and on one line.
- **`is_exported`** is `public`, and what an interface has without `private`.
- **Calls** have the name as it is written, `items.add` or `Map.Entry` for `new Map.Entry<>()`. `receiver_type` is the way to the object, in the words of [written-types.md](../../../docs/plans/written-types.md).
- **Complexity:** `if`, loops, `catch`, `? :`, each `case` with a value, `&&` and `||`. A function in another one counts for both. `cognitive_complexity` follows the [paper](https://www.sonarsource.com/docs/CognitiveComplexity.pdf), without its point for recursion: an overload with the same name looks the same.
- **Copied code:** names, words and values are tokens. Brackets and commas are in the list, but don't count towards `minTokens`.
- **Notes** such as `TODO:` and `FIXME(anna):` count only in comments.

- **Imports** are as they are written, `a.b.*` for an open one. `scopes.owner_symbol_name` of the file is its package.
- **References** are names of types, `Limits` of `Limits.MAX`, and as `member` each method that is called on something or passed on as `Limits::check`.
- **`value_type`** of a field, a method and a value of an enum is the written type. Nothing for a `T`: outside of the type, nobody knows which type stands for it.
- **Tests** are methods with `@Test`, any other annotation that ends with `Test`, `@TestFactory` or `@TestTemplate`, and `test…` in a class that extends a `TestCase`. **Annotations** are rows of `decorators`.

## Files with a mistake, or newer than the grammar

The parser goes on behind a part that it can't read, so a file keeps the rest of its symbols. Each such part is a row in `parse_errors`, with `line_end`. **A definition at such a part may have the wrong lines or the wrong name, so each answer says it for that definition:** `show` and `search` with the line, a query with a remark. A definition elsewhere in the file is as good as in any other.

**Some files never end,** so the parser may only take so many steps for each byte (`parse.rs`). It goes by steps and not by the clock, or the same file would give other rows on a slower day. Such a file has no symbols, and says so.

## How right it is

On 31 December 2026, compared with javac 17's own parser: types, methods, fields and calls with their lines, parameters and cyclomatic complexity.

| Project      | Files |   Facts | Different                                                  |
| ------------ | ----: | ------: | ---------------------------------------------------------- |
| gson         |   263 |  30,851 | 0                                                          |
| JUnit        | 1,693 |  97,187 | 4 methods with a parameter less (\*)                       |
| Spring Boot  | 7,855 | 379,973 | methods with a parameter less, in 8 files (\*)             |
| commons-lang |   651 | 114,244 | 1 file with a text from a fuzzer, which can't be read (\*) |
| logstash     |   630 |  36,578 | 0                                                          |
| netty        | 3,603 | 298,817 | 5 methods with a parameter less (\*)                       |
| Guava        | 3,264 | 404,289 | 19 methods with a parameter less (\*)                      |

(\*) All of them are marked. The grammar doesn't know `Object @Nullable ... rest`, which is valid Java. The last four projects were read only after the table was done.

- **Known answers:** all 25 cases about gson and JUnit hold, 456 of 456 items.
- **One mistake in each file,** as an edit leaves it: 6 % of the definitions in these files are gone and 1 % have another signature, nearly all of them next to the mistake. 0.07 % are wrong without a mark.
- **Cognitive complexity:** the same number as PMD 7.31 for 97 % of 2,758 methods. PMD counts a call of an overload as recursion, and a loop below `else if` one level too deep.
- **Updates:** random edits with Java files give what a new index gives.
- **Time and size:** Spring Boot, 27 MB of Java, takes 4.2 s of computing and 400 MB of memory, and its index has 200 MB. The grammar adds 0.5 MB to the program, 0.1 MB packed.
- **A TypeScript project pays nothing:** indexing Excalidraw takes 23.5 to 23.6 billion instructions with Go and Java in the program and without them.

## One more language

1. Its grammar in `Cargo.toml`, with the version pinned, and its table in `languages/`. The names of the nodes are in `node-types.json` of the grammar. A name that doesn't exist stops every test.
2. Its row in `codemap_db/src/unfollowed.rs`. The views of the schema know the name already.
3. The licence of the grammar in `npm/licences/`, if its crate has none.
4. A judge that prints what the parser of the language finds (`judge/compare.ts` says how), and known answers from real projects. Before the table, or the table becomes the judge.

The queries that come with the grammars (`tags.scm`) aren't used: that of Java has no enum, record, constructor or field, and none says where a function belongs or how it is called from outside.

## Links

A name of a type means, in this order: a class in the function around it, a type in the class around it or in one of its bases, an import, the own package, and `import a.b.*`. The files say themselves which package they are, so no Gradle and no Maven is read. If two modules have the same full name, the nearest one counts.

A call goes to the method of the written type, or of its nearest base. `codemap_names/src/calls/java.rs` has the rules, and `codemap_index/tests/updates/written_java.rs` a known answer for each. **Open stays what the text doesn't say:** the parameter of a lambda, `list.get(0)`, a `T` from outside, and a method that a class of a library may have, too.

**Overloads** that take as many arguments aren't told apart. The call then has no `callee_symbol_id`, and `receiver_symbol_id` is the type that declares them. `impact` counts all overloads of a type as one, so there it is certain.

On 31 December 2026, against javac's analysis (`scripts/known-answers/java/judge`), with tests. No rule was made for the last two projects before they were measured, and three were afterwards, because of Guava: for a second copy of a module, for a class that extends one of a library, and for two `import static` of one name.

| Links                                      |   gson | commons-lang |   JUnit |   jsoup |   Guava |
| ------------------------------------------ | -----: | -----------: | ------: | ------: | ------: |
| Calls that lead to one method              |  9,033 |       31,424 |  31,979 |  17,498 |  74,169 |
| **of these wrong**                         |      0 |            0 |      24 |       1 |      35 |
| Calls that lead to the overloads of a type |  2,791 |       13,658 |  11,212 |   4,531 |   8,236 |
| **of these wrong**                         |      0 |            0 |       4 |       0 |       0 |
| `Type::method`, all right                  |     28 |          531 |     781 |      35 |     307 |
| Calls into the project that stay open      |     73 |          629 |   2,536 |     793 |   3,560 |
| Files that use another one                 |  1,374 |        1,899 |  10,399 |   1,426 |  10,717 |
| of these wrong / missing                   | 0 / 26 |      1 / 104 | 5 / 669 | 1 / 124 | 9 / 758 |

Missing uses between files are those that no name says: `order.first().price()` uses the file with `price`. `affected` gets there over the file of `Order`, which names it.

**The [115 questions](../../../scripts/known-answers/README.md)** that were drawn before: 119 of 140 cases are all right, with those for level 1. No certain caller is wrong: the 158 other rows say themselves that they go through an interface or a base class and may run another method.

**Costs:** Spring Boot (9,186 files) takes 130 billion instructions instead of 73 at level 1, 390 MB of memory instead of 210, and its index 420 MB instead of 200. A project in TypeScript pays nothing: Excalidraw takes 23.6 billion instructions with and without it, cal.com 56.4 to 57.3.

**Not done:**

- Overloads by the types of their arguments, and the elements of `List<Store>`.
- The lists of unused code leave Java out: annotations, reflection and `META-INF/services` can use anything.
- `rename`, `move` and `delete`.
- `aarch64-unknown-linux-ohos` isn't built with a grammar: there was no SDK. The other 18 targets are, also with six more grammars.

**Other languages, measured and not built** (what each adds to the program, in brackets packed): C# 5.7 MB (0.42), Kotlin 3.6 (0.37), C++ 3.5 (0.34), Ruby 2.2 (0.22), PHP 0.9 (0.14), C 0.7 (0.12), Swift 17.7 (1.19). The start stays below 10 ms with all of them. `mago-syntax` reads PHP faster than its grammar, but brings about 50 crates, among them `blake3` with C and assembler, and a second `notify`. In C and C++, nearly half of all files have a part that the grammar can't read.

## Checks

```bash
cargo test -p codemap_structure
cargo test -p codemap --test java                       # in all commands, beside TypeScript
cargo test -p codemap_index --test updates java            # random edits, and a known answer for each rule
just fast && cd ..
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/java
cd rust/crates/codemap_structure/judge                  # these need a JDK 17
bun compare.ts <codemap> java <folder>…                 # with javac's parser
bun damaged.ts <codemap> .java <folder>…                # one mistake in each file
bun pmd.ts <index.db> <pmd.csv> <name of the folder>    # complexity, the csv as pmd.ts says
javac --enable-preview -source 17 -d <out> Ways.java && java --enable-preview -Xss64m -cp <out> Ways <folder> <jars>
```
