# Java, level 2

> **Status:** steps 1 and 2 are built, and the outside check of step 5 has begun, all on 31 December 2026. What it does and how right it is stands in the [README](../../rust/crates/codemap_structure/README.md#links). Open: the types of arguments (3), and unused code (4).

Follow imports and names in Java files, so that `impact`, `affected`, importers, base types and unused code work as they do for TypeScript. From the text alone: no Gradle, no Maven, no compiler, no class files.

**When it's done** stands in [rust.md](rust.md#when-a-language-is-done). The limit that decides: at most 1 % of the links are wrong. What isn't certain stays possible, with its reason.

## Why it can work

Java writes its types down. A probe ([`Ways.java`](../../rust/crates/codemap_structure/judge/Ways.java)) went by simple names, without imports, and asked the compiler afterwards. Of 11,020 calls that it led to one method, 15 were wrong (0.14 %).

What the compiler says about gson, commons-lang and JUnit decides the design:

| Fact                                                             | gson | commons-lang | JUnit |
| ---------------------------------------------------------------- | ---: | -----------: | ----: |
| Uses between two files without an import: the same package       | 22 % |         65 % |  22 % |
| Types that aren't named like their file, most of them in another | 67 % |         57 % |  58 % |
| Names of types that several files have                           |  8 % |          5 % |   7 % |
| Calls that lead to an overloaded method                          | 36 % |         49 % |  35 % |
| Calls that lead to a method of an interface                      |  2 % |          3 % |  11 % |

So imports alone aren't enough, a type needs its outer type, and overloads aren't a rare case.

## How a name finds its type

In the order of the language, and the first one counts:

1. A type parameter of the method or the class. Its bound is known, itself it is nothing.
2. A type in the class around it, or in one of its bases, from the inside to the outside.
3. `import a.b.C;`, also `import static a.b.C.D;`.
4. The same package, in all folders of the project that have it.
5. `import a.b.*;`. If two packages give the name, it is possible.

**Where a package is, its files say.** `package a.b;` in `x/src/main/java/a/b/C.java` makes `x/src/main/java` a source folder. No build file is read. If two modules have the same full name, the one in the same module counts (`src/test` sees `src/main` beside it), and otherwise it is possible.

A name that none of these gives is a library's, unless there is an `import a.b.*` of the project or a base outside of it: then it is possible.

## What the extractor adds

| Table                                       | Row                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `imports`                                   | one for each `import`, and one for each file of the same package that is used, as `from a import b` in Python has one per file |
| `import_specifiers`                         | the type or the static member                                                                                                  |
| `references`                                | names of types, and members behind a type: `Limits.MAX`, `Type::method`                                                        |
| `type_heritage`                             | `extends`, `implements`, and the base of a class without a name                                                                |
| `symbols.value_type`, `calls.receiver_type` | ways, as in [written-types.md](written-types.md)                                                                               |
| `decorators`                                | annotations                                                                                                                    |
| `test_suites`                               | methods with an annotation of JUnit or TestNG, by its name                                                                     |

## How a call finds its method

- **`save()`**: the class around it and its bases, then the class around that one, then static imports.
- **`store.save()`**: the written type of the variable, the parameter or the field, then its members and those of its bases. `this`, `super`, `new Store()`, a cast, and the result of a method are written types too. `var` has the type of its value.
- **Overloads** by the number of the arguments first. Then by what is written: a literal, `null`, a variable with its type. If several are left, the call is possible for each of them, with the reason "one of 3 overloads". A question about `Store.save` asks for all of them, so there it is certain.
- **A method of an interface** is the one that is declared there. Who implements it is a second step in the answer, `possibly`, as for TypeScript.
- **A parameter of a lambda without a type** is possible.

## What nobody can know from the text

Said as possible, never left out: `@Bean`, `@EventListener` and other annotations that let a framework call a method, reflection, `META-INF/services`, serialization (`readObject`), code that a processor generates (Lombok's `getName()`: the field is known, so the call leads to it as possible). Lists of unused code leave these out and count them.

## Order

Each step ends with its known answers, the comparison with the compiler over whole projects, and random edits against a new index.

1. **Types:** packages, imports, `references`, bases. Then importers, `type-descendants` and cycles work, and `affected` over files.
2. **Calls** on the shared walk of written types, without overloads that stay open.
3. **Overloads** by written types of the arguments.
4. **Tests and frameworks:** `affected` names tests, unused code leaves out what may be called from elsewhere.
5. **The outside check** in projects that no rule was made for: Spring Boot, netty, and an application with Lombok.

**Stop and ask** if step 2 has more than 1 % wrong links or fewer than 80 % of the compiler's links in one of the three projects.

## The proof

- **115 questions** in [`scripts/known-answers/java`](../../scripts/known-answers/java), drawn by fixed rules from what javac's analysis says ([`Links.java`](../../scripts/known-answers/java/judge/Links.java), [`draw.ts`](../../scripts/known-answers/java/judge/draw.ts)): callers with shared names, overloads, interfaces and method references, implementers, users of a file, tests that a change reaches.
- **All links of a project** against the same judge: 11,946 calls in gson, 45,840 in commons-lang, 45,559 in JUnit. Wrong and missing links are counted apart.
- **Costs:** Spring Boot (8,742 files) is indexed in 4.2 s of computing at level 1. A TypeScript project pays nothing.
