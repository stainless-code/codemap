# Rust core — plan

> **Status:** proposed, nothing in the repository yet · **Effort:** XL, in slices · **Go or no-go after slice 2**
>
> **Motivator:** codemap should answer for any codebase, not only for TypeScript, JavaScript and CSS. Each language adds files to parse and rows to store, and both are slow from JavaScript. So the part that builds the index moves to Rust before the second language comes, and every language after it is written once.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform)

---

## What we measured

A throwaway prototype against 0.17.0, on cal.com (6,115 files, 1.45 million rows), Linux arm64, 12 cores, Node 26, December 2026:

| Step                                           |                   0.17.0 |                     Prototype |
| ---------------------------------------------- | -----------------------: | ----------------------------: |
| Parse all files, or only the 5,079 TS/JS files |    709 ms, all our facts | 11 ms, only oxc's own symbols |
| Insert all rows                                |                    3.1 s |                         1.0 s |
| Build the lookup indexes                       |                    1.6 s |                         1.4 s |
| Start, open the index, one lookup              | 104 ms, checks freshness |          1 ms, checks nothing |
| Visit every node of Django (tree-sitter)       |     1,021 ms, WASM in JS |                  192 ms, in C |
| Whole full index, the right side estimated     |                    7.3 s |                    3 to 3.5 s |

What the numbers don't say:

- **The prototype extracts almost nothing.** Our extractors will add time to the 11 ms.
- **oxc's scopes don't replace ours.** oxc counts 291,769 references where the index holds 557,582, and 152,855 of ours are members such as `save` in `api.save`. The rest of the gap isn't explained yet. Our own walker ([R.11](./substrate-extraction.md#decisions)) gets ported, not dropped.
- **Lookup indexes and the commit stay as slow as they are.** On n8n they are 34 of 97 s. Only storing less helps there ([#553](https://github.com/stainless-code/codemap/issues/553)).

[#316](https://github.com/stainless-code/codemap/issues/316) asked for a Rust parser and was closed, rightly: parsing alone is 11 of 97 s on vscode. This plan is another case. The core also stores and links the rows, and it is the place where new languages go.

**What it won't do:** make agents answer better. The trial in [#790](https://github.com/stainless-code/codemap/issues/790) showed no gain from asking codemap more often, and speed doesn't change that. The gain is reach, time and memory.

---

## Decisions

| #    | Decision                                                                                                                                                                                                                                                            | Why                                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C.1  | **A program of its own, `codemap-core`, started as a child process.** No N-API module.                                                                                                                                                                              | Two copies of SQLite in one process can [break each other's locks and damage the file](https://www.sqlite.org/howtocorrupt.html#multiple_copies_of_sqlite_linked_into_the_same_application). It also runs the same under Node and Bun, and a crash can't stop the server.                                                                                                                |
| C.2  | **The core writes the index itself.** Only progress, phase times and errors come back, as one JSON object per line.                                                                                                                                                 | Handing rows to JavaScript is part of today's cost.                                                                                                                                                                                                                                                                                                                                      |
| C.3  | **One source for the schema.** The build writes the DDL of `src/db.ts` to a file that the core compiles in. A different `SCHEMA_VERSION` is an error.                                                                                                               | Two hand-written schemas drift apart.                                                                                                                                                                                                                                                                                                                                                    |
| C.4  | **First the same rows, then better ones.** While a part moves, it gets no new table, column or fix. A bug found on the way is fixed in TypeScript first.                                                                                                            | Otherwise nobody can tell a port error from an improvement.                                                                                                                                                                                                                                                                                                                              |
| C.5  | **The same parser versions on both sides** while both exist: oxc, oxc-resolver, Lightning CSS.                                                                                                                                                                      | A few commands parse at question time and stay in TypeScript for now: `change-declarations.ts`, `file-patterns.ts`, `import-scan.ts`.                                                                                                                                                                                                                                                    |
| C.6  | **The TypeScript path of a part is deleted** one release after its Rust path became the default.                                                                                                                                                                    | A fallback that stays is a second product.                                                                                                                                                                                                                                                                                                                                               |
| C.7  | **Languages are built in.** Nothing to install, nothing to register. This replaces the public adapter API of [#314](https://github.com/stainless-code/codemap/issues/314) and the separate package of [#315](https://github.com/stainless-code/codemap/issues/315). | One download that knows your project beats a list of packages. It stays small: the parsers of twelve languages (Python, Go, Java, C#, Ruby, PHP, Rust, C, C++, Kotlin, Swift, Scala) add 2.6 MB to the download, 31.5 MB on disk. And no foreign code runs while indexing ([Floors](../roadmap.md#floors-v1-product-shape)). What people add themselves is text, in [packs](./packs.md). |
| C.8  | **Each language has a [level](#levels-of-a-language), and the answer says which.**                                                                                                                                                                                  | Unknown stays unknown.                                                                                                                                                                                                                                                                                                                                                                   |
| C.9  | **The core never runs code of the project.** The TypeScript side reads `config.ts` as today and passes the result on as JSON.                                                                                                                                       | [Floors](../roadmap.md#floors-v1-product-shape)                                                                                                                                                                                                                                                                                                                                          |
| C.10 | **Tables, recipes and SQL stay the contract.**                                                                                                                                                                                                                      | [Moat A](../roadmap.md#moats-load-bearing)                                                                                                                                                                                                                                                                                                                                               |

---

## Shape

```text
codemap (TypeScript)                      codemap-core (Rust)
  CLI, MCP, HTTP, recipes, config   ──►     read files, parse, extract
  lock, git, freshness              ◄──     store, link
            │          phases, errors                │
            └────────►  .codemap/index.db  ◄─────────┘
```

The cut is where the code already has one: bindings, heritage and calls read their input from the database, not from the parser. So the core can write the raw rows first, while TypeScript still links them.

A language is one module with two jobs:

```rust
trait Language {
    /// Which files are mine? Some only show it in their first line.
    fn reads(&self, path: &Path, first_line: &str) -> bool;
    /// `wanted` holds the kinds of facts that the question needs (#553).
    fn extract(&self, file: &SourceFile, wanted: Kinds, rows: &mut Rows);
    /// Where does this import lead? Level 2 and up.
    fn resolve(&self, import: &Import, project: &Project) -> Resolution;
}
```

`Rows` has room for the lines of [#671](https://github.com/stainless-code/codemap/issues/671), so each new language gets copied code too. JavaScript and TypeScript keep oxc, CSS keeps Lightning CSS. The others start with [tree-sitter](https://tree-sitter.github.io/tree-sitter/), unless a better parser exists as a Rust library.

### Levels of a language

| Level            | What works                                                                                                      | What it takes                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **1. Structure** | `show`, `search` with the function around a hit, sizes, complexity, copied code. Calls by name, marked as such. | A parser and an extractor                                                                                       |
| **2. Linked**    | `impact`, importers, cycles, unused code, `affected`, gates                                                     | The rules of the language for modules and names, and [known answers](../../scripts/known-answers/README.md)     |
| **3. Typed**     | `api.save()` leads to one method                                                                                | Facts from the compiler of the language, for example an imported [SCIP](https://github.com/scip-code/scip) file |

---

## Slices

Each one goes through all layers and ships ([tracer bullets](../../.agents/rules/tracer-bullets.md)). Until its limits hold, the core only runs with `CODEMAP_CORE=1`.

1. **CSS, all the way.** Small tables, but everything around them is real: the program, the schema file, the child process, phase times, a package per platform, all platforms of [`release/contract.json`](../../release/contract.json) in CI, licences of the crates.
2. **All raw rows of a full index:** TypeScript, JavaScript, the imports of Vue, Svelte, Astro and MDX, and text files. TypeScript links. **Then go or no-go.**
3. **Python, level 1.** The first gain that users see. It also tests the `Language` trait, because an interface with one user is a guess. Recipes that assume JS and TS are found and fixed here.
4. **Linking,** in today's order, one part at a time: imports and dependencies, packages, bindings, cycles, re-export chains, heritage, calls.
5. **Updates:** one edit, 200 edits, a branch switch, the watcher.
6. **Only what a question needs** ([#553](https://github.com/stainless-code/codemap/issues/553)). Then the core is the default, and C.6 applies.
7. **Vue, Svelte and Astro in full:** what their scripts define, and what a template calls. People who use codemap today have these files.
8. **Python, level 2.** Then Go. After that, whichever language people ask for.

Moving the CLI, the MCP server and the search to Rust as well, so that codemap needs no Node, gets its own plan after slice 6.

---

## Limits, set before we start

Measured with [`bun run measure`](../benchmark.md#full-index-of-six-repositories) against the release before, on one machine.

**After slice 2, go or no-go:**

- [ ] The six repositories give the same rows: no difference in `indexRows` from [`index-rows.ts`](../../src/test-helpers/index-rows.ts)
- [ ] A full index takes at least 25 % less time on cal.com, and 15 % less on n8n and on vscode
- [ ] Its peak memory is at least 30 % lower on all three
- [ ] No everyday job is over [its limit](../benchmark.md#limits)

Missed: close the plan with the numbers, delete the core, and look for another way to Python.

**After slice 5:**

- [ ] The same rows again, also in [`update-equals-rebuild.test.ts`](../../src/application/update-equals-rebuild.test.ts) with the core
- [ ] At least 45 % less time on cal.com and 25 % less on n8n and on vscode

**For level 2 of each language:**

- [ ] At least 20 known answers from three projects, written down before the first run, that don't come from codemap
- [ ] Per case, no more items that are silently missing or wrong than TypeScript has in the last release
- [ ] The numbers stand on [Languages and limits](../../apps/docs/content/start/languages-and-limits.mdx)

---

## Where a port goes wrong

- **Columns.** oxc in Rust counts UTF-8 bytes, the npm package and our index count UTF-16 units. Fixtures need emoji and accents.
- **Text that JavaScript treats its own way:** `\s`, `$` and `^` in regular expressions, CRLF, the order of `sort()`, and invalid UTF-8, which becomes U+FFFD before we hash it.
- **Hostile files.** Very deep nesting overflows a native stack and ends the process, and no `catch` helps. The core needs large stacks, a time limit per file, and a record of the file it was in.
- **Files with syntax errors** keep the rows they have today.
- **`--ephemeral`** uses a database in memory, which a child process can't share. See the open questions.
- **Apple Silicon.** Linux builds that archive today because nothing is compiled ([packaging](../packaging.md#releases)). That ends with slice 1.
- **`npm install --omit=optional`** leaves the program out. The message has to say so, and how to fix it.

---

## Open questions

Slice 1 answers the first two.

1. What does a reader see during a full rebuild today? The core must not show less.
2. `--ephemeral`: a file in the temporary folder, deleted once it is open, or the whole database through a pipe? The first is simpler, but the docs promise what gets written.
3. Which platforms come next? With an own program, musl Linux and Windows on ARM become possible.

---

## Not here

- **Embeddings, and a model in the box** ([Floors](../roadmap.md#floors-v1-product-shape)).
- **A number instead of the path in each row.** Views made joins slow, see [#767](https://github.com/stainless-code/codemap/issues/767).
- **References computed on demand instead of stored.** Parsing is now fast enough to try it, and references with their bindings are two thirds of all rows. It may fail for the same reason as #767, so it gets a probe with the limits from there, after slice 6.
- **Types from the TypeScript compiler.** That needs no Rust and gets its own probe.
