# codemap_js

What TypeScript, JavaScript and Vue files declare, use, call, import and export, and what the scripts in Svelte, Astro and MDX files import. It ports `parser.ts`, `parse-script.ts`, `script-parts.ts` and `src/extractors/`, all but the tokens for copied code.

```rust
let arena = Allocator::new();
let rows = codemap_js::extract(&arena, &source, "src/shop.ts");
let rows = codemap_js::extract_component_file(&arena, &source, "src/Shop.vue"); // None if it can't be read whole
let rows = codemap_js::extract_script_parts(&arena, &source, "src/Shop.svelte"); // None for other files
```

`path` is the one in the index: its ending says how to read the file, and it shows whether the file is a test.

## What it gives

The rows of the TypeScript version, in the same order. What isn't obvious:

- **They borrow their text** from the source and the arena, so both have to live as long as the rows. An arena can be used again after `reset()`.
- **References between rows are indexes:** `import_index` into `imports`, `caller_symbol_index` into `symbols`, `parent_index` into `test_suites`, scopes by their `local_id`.
- **`None` stands for a column that the TypeScript version leaves out.** `name_line` is only there if it isn't `line_start`, and a call that stands for a created function has no `scope_local_id`.
- **`value_type` and `receiver_type`** are values. `to_json()` gives the text of the column.
- **TODO notes and suppressions** come from `codemap_text`.

It never ends the process: the stack is made large enough before a file is read. A panic of oxc unwinds, so the caller can go on with the next file. It has no time limit; `codemap_index` has one.

## How it works

`walk.rs` is the one walk over the tree. It visits the nodes in the order of the ESTree visitor of npm's `oxc-parser` and asks each extractor in the order of `EXTRACTORS_IN_CALL_ORDER`, because ids come from the order of the rows. Where oxc's own tree has another shape or order than ESTree, the reason stands there. `ast.rs` answers what ESTree would say about a node.

| File                                                    | Rows                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------- |
| `symbols.rs`, `members.rs`, `modules.rs`, `patterns.rs` | symbols, type members, parameters                          |
| `references.rs`, `unindexed.rs`                         | references                                                 |
| `calls.rs`, `value_types.rs`, `value_type.rs`           | calls, and what their receivers are                        |
| `scopes.rs`, `this_class.rs`                            | scopes, and which class `this` is                          |
| `module_record.rs`, `requires.rs`, `dynamic_imports.rs` | imports and exports                                        |
| `load_patterns.rs`                                      | `import.meta.glob` and `require.context`                   |
| `body_hash.rs`                                          | the hash of a function: oxc writes ESTree, but in our text |
| `parse.rs`, `depth.rs`                                  | parsing like the npm package, and the stack for it         |
| `component_file/`                                       | Vue files, with their templates                            |
| `script_parts/`, `imports_walk.rs`                      | the scripts in other files, and imports in Svelte's markup |

Raise `oxc` only together with `oxc-parser` in `package.json`.

### A Vue file

`oxc-htmlish-parser` reads the markup and says where each piece of code stands. oxc reads the pieces, and each one is moved to its place in the file. So a rename can change it there.

**The component is a function with the name of its file,** as one of React is: a symbol of the kind `component`, which is the default export. The code of `<script setup>` or of `export default { … }` is its body, and so is the template. That needs no second way for anything: `{{ format(total) }}` is a call of `format` by `Shop`, `<Cart />` is a use of the component, and `v-for="item in items"` has the scope of `items.map((item) => …)`. A component has no `body_line_count`, because it isn't a long function.

What the names in a template mean:

- **`<my-shop>`** is `MyShop`, `myShop` or `my-shop`, the first that the script has. A name that browsers know, such as `<label>`, is never a component. `<Form.Item>` is code: the member `Item` of `Form`.
- **`:total`** stands for `:total="total"`, `ref="input"` for the variable `input`, and `v-focus` for `vFocus`, the last two only if the script has the name. `v-bind(color)` in a style is a use too.
- **Without `<script setup>`,** `{{ total }}` is a member of the component. The index says that nobody knows which one. `<Cart />` is the import of that name, because `components: { Cart }` registers it: so do all 341 places in uptime-kuma, praeco and element-plus.

**Its props are its members:** rows of `type_members` with the name of the component, from `defineProps` with a type, also with one that has a name in the same file, from an object or a list, and from `props:`. `impact Shop.total` lists the tags that set `total`, and says how many pass on an object with `v-bind="rest"`, which may hold it too, and how many places hand the component on, as `import("./Shop.vue")` or `return { Shop }` do. A type from another file has its members there, so such a component has none here.

**Not read:** a file with broken markup, a template in Pug, a script in another file or language, and more than 256 elements in each other. `extract_script_parts` has the imports of such a file, and the answers say that its calls aren't read. Of 1,493 files in elk, koel, directus and uptime-kuma, all can be read. In code, a character reference such as `&quot;` is a syntax error in that place, which occurs once in them.

### What shows that Vue is right

Measured on 31 December 2026 in koel, elk, directus and element-plus.

**Another judge.** `judge/judge.ts` asks TypeScript's own server with Vue's official plugin, and compares the answers with the index:

| Question                         | Both | Only the judge | Only codemap |
| -------------------------------- | ---- | -------------- | ------------ |
| koel: who uses this name         | 2050 | 12             | 0            |
| koel: who imports this component | 421  | 0              | 0            |
| koel: which tags set this prop   | 744  | 51             | 9            |
| elk: who uses this name          | 177  | 1              | 0            |
| elk: who imports this component  | 4    | 0              | 0            |
| elk: which tags set this prop    | 0    | 0              | 2            |

- The 13 names stand left of `as` in an import, or come out of `await import(…)`.
- 50 of the 51 props are on a tag that the script declares itself: 35 with `defineAsyncComponent(() => import(…))`, 15 out of a composable. Codemap leads such a tag to that constant. The last one is `@dblclick` for a prop called `onDblclick`.
- What only codemap has is right: `aria-label` for a prop called `ariaLabel`, and two props on an imported component.
- elk hardly imports anything, because Nuxt gives its names to every file. How codemap follows them is in the README of `codemap_modules`.

**TSX in a Vue file** is read like a `.tsx` file: the scripts of the ten such files in element-plus gave the same 1,201 rows there. Only the rows that say who creates an object are more, because the component around it is a function.

`impact` gives these tags: for 122 props of koel, it lists 223 that the judge has too, and 9 more, which are right (`aria-label`). It misses 7, all on a component that something hands on, and each of those answers says so.

**Before and after.** The lists of unused exports, imports, files, functions and enum members lost no row in the four projects. 15 exported types came in that nobody uses outside their Vue file, and three imports in koel that nobody uses. A cycle in directus is gone, because one of its imports only takes a type. `affected` names the same tests for 25 files of each project.

**Random edits.** An updated index had the same rows as a new one in 417 rounds with commands and 267 with a server that runs all the time: `bun rust/tasks/updates.ts components <seed> <seconds>`, with `SERVER=1` for the second. 14 of those rounds were in koel's code, the others in a small app.

**What it costs,** as the least of three runs:

| Project         | Vue files | CPU           | Memory       | Index        |
| --------------- | --------- | ------------- | ------------ | ------------ |
| immich, without | 0         | 2.11 → 2.10 s | 199 → 203 MB | 88 → 88 MB   |
| koel            | 424       | 0.83 → 1.01 s | 79 → 93 MB   | 27 → 36 MB   |
| elk             | 264       | 0.35 → 0.41 s | 33 → 49 MB   | 4 → 8 MB     |
| directus        | 612       | 3.62 → 4.31 s | 210 → 236 MB | 136 → 158 MB |
| element-plus    | 1023      | 1.56 → 1.97 s | 117 → 143 MB | 48 → 64 MB   |

**What is next:**

1. `@click="save"` with `methods: { save() {} }`, and `v-if="ready"` with `computed`, in the same file.
2. A tag of `defineAsyncComponent(() => import("./Shop.vue"))` as a use of `Shop`.
3. The markup of Svelte, then of Astro.

## Checks

```bash
cargo test -p codemap_js                                        # tests/cases, the same as src/js-cases.test.ts
just fast && bun tasks/compare-files.ts <project>               # every file of a project
bun tasks/shake-files.ts <project> <list> <out> <seed> <count>  # breaks files at random
bun tasks/compare-files.ts <out> <out>/list
target/release/extract <project> --time < <list>                # how long it takes
bun crates/codemap_js/judge/judge.ts <project> <index.db> <plugin> <folder>  # Vue against its language server
```

**A new case** is a line in `tests/cases/*.jsonl` with only `path` and `source`. `just cases` fills in the rows. `syntax.jsonl` and `scripts.jsonl` are also what `shake-files.ts` puts into files.

oxc reads nothing of a file with a fatal error, so most broken files prove little. `shake-files.ts` takes back eleven of twelve fatal changes.

## Differences that stay

- **A JSX name with an escape,** `<\u{61}b />`: npm's `oxc-parser` writes JSON that can't be read, and the whole file has no rows. Here it has them.
- **Half of a surrogate pair in JSON:** in `e["\ud800"]` or `enum E { "\ud800" = 1 }`, the key is U+FFFD here, as in the columns without JSON. The TypeScript version writes `\ud800` into `taken_members`, `members`, `value_type` and `callee_name`.
- **How deep is too deep.** Both answer `nested too deeply to parse`. The TypeScript version does as soon as the stack of a thread is full, this one above 1 GiB of stack, which is about half a million open tokens. If a quick count finds that many, an exact one follows, which knows comments, texts and JSX from code. It gives up on a few places that could mean two things, such as `/'/` behind an object. Then a file with half a million tokens and hardly a `;` isn't read either.
- **Whether a regular expression is valid** is decided by oxc, not by the engine that runs codemap. Bun accepts `/\é/u`, the standard doesn't: here the `value` of such a constant is `null`.

## Different on purpose

Better than the TypeScript version. `rust/tasks/wanted.ts` has a rule for each, by the same name, so a comparison reports only what else differs. In the cases, `better` holds these rows.

- **Types are complete** in signatures, return types, members and the types behind a base. There, `x: "a" | string` is `string`, `x: A | (() => void)` is `A`, `Promise<"x">` is `Promise`, `[start: number]` is `[]`, and `(A | B)[]` is `A | B[]`. What has no short form stands as it is written, on one line and without comments.
- **A variable that the code takes out of the environment is known by its name,** as in `const { PORT } = process.env`. There, only the whole object is noted. `import.meta.env`, `Bun.env` and `Deno.env.get()` count too, also in the scripts of `.vue`, `.svelte` and `.astro` files.
- **The hash of a body sees the values of objects and elements,** and what a class in it holds. There, `{ x: 1 }` and `{ x: save(all) }` give the same `body_hash`, and so do `<Shop at={1} />` and `<Shop at={load(all)} />`. Names still don't count.
- **The hash of a body sees operators.** There, `a && b` and `a || b` give the same `body_hash`, and so do `a += 1` and `a -= 1`.
- **The variable of a loop is one symbol.** There, `for (const x of xs)` gives two symbols `x`, one without the function around it, and `file_metrics` counts both.
- **`as const` names nothing.** There, `[1] as const` is a reference to a value named `const`, which leads nowhere.
- **A rest parameter has its type:** `...names: string[]`. There it has no `type_text`, and the signature is `...names`.
- **A parameter stands at its name, not at its decorator.** There, `@Query() page?: string` stands at `@`, and its reference too, also when the name is on another line.
- **A method without parameters has its type parameters.** There, `get<T>(): T` has no symbol `T`, and the `T` behind it leads nowhere, or to another `T` outside.
- **`await promise` waits for a variable.** There, the name `promise` is taken for the step `"promise"` in a path, so `(await promise).open()` finds no method.
- **A base with a dot has its type arguments:** `extends React.Component<Props>`. There, `type_args` is empty for it, and filled for `extends Component<Props>`.
- **A default class without a name has members.** There, the methods of `export default class {}` are no symbols, `this` in them has no class, and its base is missing.
- **Each component of a statement counts.** There, `const A = () => <a />, B = () => <b />` has only `B`, with the hooks of both.
- **A member can be called `0`:** `type A = { 0: string; 1: string }`. There, it is missing in `type_members`.
- **A union of objects has members:** `type Result = { ok: string } | { error: string }` has two rows in `type_members`. There, only a single object and an intersection have some.
- **An empty frontmatter ends at once.** There, in MDX, it reaches to the next `---`, and imports in between are lost.
- **Imports in the markup of a Svelte file count:** `{#await import("./Map.svelte")}` and `load={() => import("./Map.svelte")}`. There, only those in its scripts do, so `affected` misses a test that needs `Map.svelte`. In immich and open-webui, 17 importers of 436 components were missing. Vue and Astro have none of these in 1,669 files. A type such as `import("./Map.svelte").Place` in a script still doesn't count.
- **What Docusaurus runs is code.** In MDX, it takes away the fence `mdx-code-block` and runs what is inside, so the imports there count. The TypeScript version skips every fence.
- **Only its own name closes an element** in Vue and Svelte. There, the name is a pattern, so `</fooXbar>` closes `<foo.bar>`, and what follows counts as the top of the file.
- **An empty script moves nothing.** There, `<script /><script src="./b">` puts the import one column too far to the right.
- **A block has a scope of its own** (`block` in `scopes`) if it declares something: braces, a `switch`, a `for (let …;;)`. It carries the name of the function around it. A `var` belongs to that function. There, all names in a function count everywhere in it, so of two with the same name in two blocks, one gets the uses of both.
- **JSDoc of JavaScript names types of other files.** `@type {import("./types").Doc}` and `@import { Doc } from "./types"` are rows in `dynamic_imports`, as in TypeScript code. There, comments are not read, so `Doc` counts as unused.
- **`declare module "./events"` takes names from its module.** In a file with an import or export, it adds to that module, so a name that nothing around it declares is one of the module's: a row in `dynamic_imports`, like `import("./events").Entity`. There, `Entity` counts as unused. And `export = rule` in such a block makes `rule` its default export.
- **A signature says `declare`** for a variable, a class or an enum, as it does for a namespace: `declare const VERSION`. There, it looks like one that the file defines. `unreached-files` leaves out files that only declare something.
- **A pattern that loads files is in the index:** `import.meta.glob("./pages/*.ts")` and `require.context("./pages", true, /\.ts$/)` are rows of `dynamic_imports` with the `source_kind` `pattern`. `source_text` holds a `LoadPattern` of `codemap_text` as JSON: the patterns from the folder of the file, with constants filled in, and `"open": true` if a part is only known when the code runs. There, nothing is stored.
- **A value is not the type of the same name.** With `import type { Contact } from "./types"` and `export default function Contact() {}` in one file, the function is the export. There, the file passes on the type, and the component seems unused.
- **Vue files have rows for everything in them,** also for their templates, see above. There, they have only their imports.
- **What a default value may replace is known.** `const { save = noop } = require("./api")` gives `save` the way `["require", [], ".save", "or"]`: it comes from there, or is something else. The same goes for `...rest` and `{ [key]: save }`. There, `value_type` is empty, and `save` of `./api` seems unused.
- **A call with a type around the name is a call:** `(save as Save)()`, `(<any>save)()`, `new (Shop as any)()`. There, `calls` has no row for it, and `save` is a value that is passed on.
- **What a tagged template gives is a result,** like that of a call: ``const Box = styled(Row)`…` `` has `["styled",[],[]]` as its `value_type`. There, it has none, as if `Box` were an object that the file writes down.
- **`typeof name` in a type is marked** with `is_qualifier`, like `Model` in `Model.Item`. TypeScript drops an import that only such places use.
- **The texts in a constant object are known,** as those of an enum are: `const Keys = { Run: "run" }` has them in `members`. There, `members` is empty, so `x[Keys.Run]()` leads nowhere.
- **A file with an unknown path is known as one:** `const { save } = await import(path)` has `[{"import":null},".save"]` as its `value_type`. There, it has none, although `require(path)` has one.

## Bugs in the TypeScript version

Copied, so that both give the same rows. To be fixed there first.

1. **`Omit<Child, "m">` and `Pick<Child, "m">` are stored as `Child`,** so a variable of this type still has the method `m`. Not worth a fix: code that compiles never calls it. With `m` left out, no call changed in three projects that use the two types 1,009 times. `Omit<Child, "m"> & { m(): void }` is right.

1. **The decorators of an abstract method have no references.** The visitor of npm's `oxc-parser` doesn't go there. Not worth a fix: TypeScript refuses such code (TS1249).
