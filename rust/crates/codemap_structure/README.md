# codemap_structure

Reads languages by a table: which node of the tree is a function, a type, a call. That gives [level 1](../../../docs/plans/rust.md#levels-of-a-language) and nothing more: what is in a file, not what its names mean elsewhere.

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
- **Calls** have the name as it is written, `items.add` or `Map.Entry` for `new Map.Entry<>()`. They are candidates: nothing says which of several methods with that name is meant, so none has a target.
- **Complexity:** `if`, loops, `catch`, `? :`, each `case` with a value, `&&` and `||`. A function in another one counts for both. `cognitive_complexity` follows the [paper](https://www.sonarsource.com/docs/CognitiveComplexity.pdf), without its point for recursion: an overload with the same name looks the same.
- **Copied code:** names, words and values are tokens. Brackets and commas are in the list, but don't count towards `minTokens`.
- **Notes** such as `TODO:` and `FIXME(anna):` count only in comments.

Imports, annotations and what a type extends have no rows yet.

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

## Where this stands

Java at level 1 works in all commands. 31 December 2026.

**Level 1 alone is thin for Java.** Names are what it has, and in Java many methods share theirs: only 34 to 37 % of the methods outside of tests in gson, JUnit and Spring Boot have a name of their own, and 42 to 62 % of all calls use a name that several methods have. So `impact` can't say much more than a search does. The [115 questions](../../../scripts/known-answers/README.md) for level 2 show it: asked at level 1, the answers have 286 right items and 3,234 wrong ones, all of them marked as candidates. What it does add: sizes, complexity and copied code for the whole project, the method around a hit, and one method (5 to 7 lines) instead of its whole file (200 to 430 lines).

**Level 2 looks good, because Java writes its types down.** `judge/Ways.java` asks for each call what the text alone says about the class of its object, and then asks javac's analysis. It is a probe that goes by simple names and doesn't even read the imports:

| Calls in the library, without tests                               |  gson | commons-lang |  JUnit |
| ----------------------------------------------------------------- | ----: | -----------: | -----: |
| Lead to one method of the project, and that is right              | 1,443 |        3,927 |  5,635 |
| **Lead to one method, and that is wrong**                         | **0** |        **5** | **10** |
| Said to lead out of the project, and that is right                | 1,204 |        4,821 |  6,839 |
| Said to lead out of it, but the method is in the project          |    10 |           17 |    585 |
| Overloads with as many parameters: their types decide             |   141 |        1,289 |  1,848 |
| Several types have the name: package and imports decide           |    10 |          200 |    834 |
| Open: a method of the project has the name, the class isn't known |    21 |          190 |    667 |

The 15 wrong ones are types with the same name and methods of a base. Nearly all that are missing come from static imports.

**Next is level 2,** by [its plan](../../../docs/plans/java.md).

**Not done:**

- `import`, annotations, `extends` and `implements` have no rows, and tests aren't known as tests.
- `aarch64-unknown-linux-ohos` isn't built with a grammar: there was no SDK. The other 18 targets are, also with six more grammars.

**Other languages, measured and not built** (what each adds to the program, in brackets packed): C# 5.7 MB (0.42), Kotlin 3.6 (0.37), C++ 3.5 (0.34), Ruby 2.2 (0.22), PHP 0.9 (0.14), C 0.7 (0.12), Swift 17.7 (1.19). The start stays below 10 ms with all of them. `mago-syntax` reads PHP faster than its grammar, but brings about 50 crates, among them `blake3` with C and assembler, and a second `notify`. In C and C++, nearly half of all files have a part that the grammar can't read.

## Checks

```bash
cargo test -p codemap_structure
cargo test -p codemap --test java                       # in all commands, beside TypeScript
cargo test -p codemap_index --test updates java
just fast && cd ..
bun run known-answers --program rust/target/fast/codemap --data scripts/known-answers/java
cd rust/crates/codemap_structure/judge                  # these need a JDK 17
bun compare.ts <codemap> java <folder>…                 # with javac's parser
bun damaged.ts <codemap> .java <folder>…                # one mistake in each file
bun pmd.ts <index.db> <pmd.csv> <name of the folder>    # complexity, the csv as pmd.ts says
javac --enable-preview -source 17 -d <out> Ways.java && java --enable-preview -Xss64m -cp <out> Ways <folder> <jars>
```
